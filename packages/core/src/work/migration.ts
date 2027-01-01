import { Vault, hash } from '../storage.js';
import { readInputRecords } from '../capture.js';
import { todayIn } from '../day-rule.js';
import { intakeReceiptSchema } from '../intake/receipts.js';
import { intakeErrorSchema, isIntakeRefusal } from '../intake/refusals.js';
import { ackPath, intakePaths } from '../intake/paths.js';
import type { HubConfig } from '../types.js';
import { readActivation, readMigration, saveMigration, snapshotText, startTransition, type Activation, type MigrationBase } from './activation.js';
import { convertLegacy } from './conversion.js';
import { readLedger } from './ledger.js';
import { readWorkLocked } from './service.js';
import { buildWorkView, selectWork } from './views.js';
import { recoveryScreen, refreshWorkLocked } from './publication.js';
import { readWorkRefusal } from './refusals.js';

// 受付の途中で止まった依頼を見落とさない。未同期の端末はここからは判別できないため、利用開始時に別途確認する。
export async function pending(vault: Vault) {
  const files = await vault.files('90_system/intake/pending');
  for (const path of await intakePaths(vault)) {
    const id = /^Input\/(REQ-[A-Za-z0-9]{32})\.md$/.exec(path)?.[1];
    if (id) {
      const raw = await vault.read(path);
      if (raw !== undefined) {
        const fingerprint = hash(raw);
        const receipt = await vault.read(ackPath(id));
        if (receipt) {
          const ack = intakeReceiptSchema.safeParse(JSON.parse(receipt)).data;
          if (ack && ack.path === path && ack.request_id === id && ack.request_hash === fingerprint) continue;
          files.push(path);
          continue;
        }
        if ((await readWorkRefusal(vault, path))?.request_hash === fingerprint) continue;
        const refusal = await vault.read('90_system/intake-errors/' + hash(path) + '.json');
        if (refusal) {
          const row = intakeErrorSchema.safeParse(JSON.parse(refusal)).data;
          if (row && row.path === path && isIntakeRefusal(row) && row.file_hash === fingerprint) continue;
        }
      }
    }
    files.push(path);
  }
  return files.length;
}

async function compare(config: HubConfig, vault: Vault, previous_epoch: number) {
  const now = new Date(), original = await readLedger(vault, true);
  const data = await readWorkLocked(config, vault, original, now);
  const before = selectWork(buildWorkView(config, data, now)).counts;
  const converted = await convertLegacy(config, data.legacy, original.state);
  const { state, legacy, mapping, warnings, conflicts, exclusions } = converted;
  const next = { ...data, ...state, legacy, activeDecisions: state.decisions.filter(d => d.state === 'active') };
  const after = selectWork(buildWorkView(config, next, now)).counts;
  const records = await readInputRecords(config);
  const waiting = await pending(vault);
  if (waiting) conflicts.push('受付が終わっていない依頼が' + waiting + '件あります');
  // 印を付けてから外した場合も、同じ見た目に戻っただけで以前の確認を使えるようにはしない。
  const operations: string[] = [];
  for (const root of ['00_inbox', '10_projects', '90_system']) {
    for (const path of await vault.files(root)) {
      if (path.includes('.sync-conflict-')) conflicts.push('同期競合があります。' + hash(path));
      if (/^90_system\/(?:item-[^/]+|candidate-declines|day-closes|decision-marks|memo-splits|project-merges)\/.*\.json$/.test(path) ||
          path === '90_system/client-preferences.json') operations.push(path, hash((await vault.read(path))!));
    }
  }
  const source = hash(JSON.stringify({
    operations, day: todayIn(config, now), inputs: records.map(r => r.rawHash), projects: data.project_ids, legacy: data.legacy,
    candidates: data.candidates, changes: data.changes, warnings, conflicts, exclusions,
  }));
  const past = data.candidates.map(c => c.candidate_id);
  const base: MigrationBase = { schema_version: 1, previous_epoch, sequence: original.requests.size, head: original.head,
    mapping, source, state, legacy, past };
  const plan = hash(snapshotText(base));
  const changes = state.items.filter(i => i.legacy_keys.length).map(i => ({
    item_id: i.item_id, kind: i.kind, state: i.state, sources: i.sources.map(s => s.input_id),
    marks: i.marks, due: i.due, reason: i.sources.length > 1 ? '引き継ぎ元を出典に残す' : '本人の項目を同じIDで引き継ぐ',
  }));
  return { base, review: {
    plan, before, after, mapping, changes, warnings, conflicts: [...new Set([...data.legacy.problems, ...conflicts])], exclusions,
    tracked: data.legacy.tracked, today: state.picks.map(p => p.item_id),
    past: { total: past.length, questions: data.candidates.filter(c => c.kind === 'question').length },
    decisions: state.decisions.map(d => ({ decision_id: d.decision_id, item_id: d.item_id, state: d.state })),
    records: records.length, corrections: data.corrections, history: original.history.length,
  } };
}

export async function previewMigration(config: HubConfig) {
  const vault = new Vault(config);
  return vault.withLock(async () => {
    const current = await readActivation(vault);
    if (current && current.mode !== 'legacy') throw new Error('移行中です。現在の状態を確認してください');
    return (await compare(config, vault, current?.epoch ?? 0)).review;
  });
}

export const migrationActions = ['apply', 'activate', 'pause', 'resume', 'legacy'] as const;
export type MigrationAction = typeof migrationActions[number];

/** 適用前の旧依頼の受付と切り替えは同じ順序でロックする。端末への配布は確定記録から何度でも作り直せる。 */
export async function migrateWork(config: HubConfig, action: MigrationAction, plan: string, devicesReady = false): Promise<Activation> {
  const vault = new Vault(config);
  return vault.withLock(() => vault.withLock(async () => {
    const current = await readActivation(vault);
    const mismatch = () => new Error('確認した差分から内容が変わりました。再確認してください');
    if ((action === 'activate' || action === 'resume') && !devicesReady) throw new Error('全端末の更新・同期と未反映の入力を確認してください');
    if (action === 'apply' && (!current || current.mode === 'legacy')) {
      const { base, review } = await compare(config, vault, current?.epoch ?? 0);
      if (review.plan !== plan || review.conflicts.length) throw mismatch();
      await saveMigration(vault, plan, base);
      await startTransition(vault, current, plan, 'staging');
    } else {
      if (!current || current.plan !== plan) throw mismatch();
      const base = await readMigration(vault, plan);
      const target = { apply: 'staging', activate: 'active', pause: 'paused', resume: 'active', legacy: 'legacy' } as const;
      if (current.mode !== target[action]) {
        if (action === 'activate' && current.mode === 'staging') {
          const { review } = await compare(config, vault, base.previous_epoch);
          if (review.plan !== plan || review.conflicts.length) throw mismatch();
          await refreshWorkLocked(config, vault);
          await startTransition(vault, current, plan, 'active');
        } else if (action === 'pause' && current.mode === 'active') {
          const last = await recoveryScreen(vault);
          const paused = await startTransition(vault, current, plan, 'paused', last?.screen.generation ?? null);
          if (!last) return paused;
        } else if (action === 'resume' && current.mode === 'paused') {
          if (await pending(vault)) throw new Error('受付が終わっていない依頼があります');
          await readLedger(vault);
          await startTransition(vault, current, plan, 'active');
        } else if (action === 'legacy' && (current.mode === 'staging' || current.mode === 'paused')) {
          const ledger = await readLedger(vault);
          // 準備中に中止するときは比較で既にあった操作を保持する。利用開始後は旧端末に見えない操作が1件でもあれば戻せない。
          const expected = current.mode === 'staging' ? base.head : null;
          if (ledger.head !== expected || await pending(vault)) throw new Error('新版の本人操作または受付中の依頼があります。新版で復旧してください');
          await startTransition(vault, current, plan, 'legacy');
        } else throw mismatch();
      }
    }
    if (action === 'pause' && current?.mode === 'paused' && !current.generation) return current;
    await refreshWorkLocked(config, vault);
    return (await readActivation(vault))!;
  }), 'intake');
}
