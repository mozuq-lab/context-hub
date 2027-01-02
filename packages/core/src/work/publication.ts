import { readActivation, publishActivation } from './activation.js';
import { z } from 'zod';
import { Vault, hash } from '../storage.js';
import type { HubConfig } from '../types.js';
import { buildScreenState } from '../screen-state.js';
import { projectIdSchema } from '../projects.js';
import { digest } from './model.js';
import { workMarkdown, workScreen, type WorkScreen } from './screen.js';
import { readWorkLocked } from './service.js';
import { buildWorkView, type WorkView } from './views.js';

const root = '90_system/work';
export const workCurrent = root + '/current.json';
const previous = root + '/previous.json';
const file = z.object({ path: z.string(), sha256: digest }).strict();
const manifest = z.object({
  schema_version: z.literal(1), head: digest.nullable(), generation: digest, slot: z.enum(['a','b']), screen: file, home: file,
  now: z.record(z.union([projectIdSchema, z.literal('_unassigned')]), file),
}).strict();
type Manifest = z.infer<typeof manifest>;
const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
const folder = (slot: Manifest['slot']) => root + '/views/' + slot;

function documents(view: WorkView) {
  const files = new Map<string, string>();
  const screen = workScreen(view);
  files.set('screen.json', json(screen));
  files.set('HOME.md', workMarkdown(view));
  const ids = new Set([...view.project_ids, ...view.items.map(i => i.project_id), ...view.decisions.map(d => d.project_id),
    ...view.judgments.map(d => d.project_id), ...view.candidates.map(c => c.project_id), null]);
  for (const id of ids) {
    const name = id === null ? '_unassigned' : projectIdSchema.parse(id);
    files.set('NOW/' + name + '.md', workMarkdown(view, id));
  }
  return { files, screen };
}

/** 読み取り側も世代と全ファイルを検査する。同期順が逆でも別の世代の行を混ぜない。 */
async function load(vault: Vault, path: string) {
  try {
    const raw = await vault.read(path);
    if (!raw) return;
    const index = manifest.parse(JSON.parse(raw)), base = folder(index.slot);
    async function checked(ref: z.infer<typeof file>, name: string) {
      if (ref.path !== base + '/' + name) throw new Error('比較用の一覧の参照先が違います');
      const text = await vault.read(ref.path);
      if (!text || hash(text) !== ref.sha256) throw new Error('一覧が同期中です');
      return text;
    }
    const screen: WorkScreen = JSON.parse(await checked(index.screen, 'screen.json'));
    if (screen.schema_version !== 1 || screen.view.head !== index.head || index.generation !== screen.generation || screen.view.generation !== index.generation ||
        screen.summary.generation !== index.generation || screen.day !== screen.view.day) return;
    const { generation, generated_at, ...content } = screen.view;
    if (hash(JSON.stringify(content)) !== generation || !Number.isFinite(Date.parse(generated_at))) return;
    const { files } = documents(screen.view);
    if (files.size !== 2 + Object.keys(index.now).length || json(workScreen(screen.view)) !== json(screen)) return;
    if (files.get('HOME.md') !== await checked(index.home, 'HOME.md')) return;
    for (const [id, ref] of Object.entries(index.now)) {
      const name = 'NOW/' + id + '.md';
      if (files.get(name) !== await checked(ref, name)) return;
    }
    return { index, screen, raw };
  } catch {
    // 破損や同期途中は前に読めた一式まで戻る。書き込みの失敗は呼び出し元へ返す。
    return;
  }
}

async function collect(config: HubConfig, vault: Vault, now: Date) {
  // 既存の承認・競合と返答待ちを引き継ぐ。AIの読み取りや下書きは確認件数に加えない。
  const { confirm, incomplete } = await buildScreenState(config, vault, now);
  if (incomplete?.length) throw new Error('確認一覧に未同期の記録があります');
  const { unread, conflicts, questions, replies, policies, proposals } = confirm;
  const view = buildWorkView(config, await readWorkLocked(config, vault, undefined, now), now,
    { unread, conflicts, questions, replies, policies, proposals });
  const ids = new Set(view.items.map(i => i.item_id));
  if (view.problems.length || ids.size !== view.items.length || view.picks.some(p => !ids.has(p.item_id)) ||
      view.items.some(i => i.prerequisites?.some(id => !ids.has(id)))) throw new Error('本人の項目を照合できません。同期と記録を確認してください');
  return view;
}

/** 世代を二つだけ保ち、ポインターを最後に差し替える。中断時は正本から再生成する。 */
export async function refreshWorkLocked(config: HubConfig, vault: Vault, now = new Date()): Promise<WorkScreen> {
  const change = await readActivation(vault);
  if (change?.mode === 'paused') {
    const restored = await recoveryScreen(vault, change.generation);
    if (!restored || !change.generation) throw new Error('復旧できる検証済みの一覧がありません');
    if (await vault.read(workCurrent) !== restored.raw) await vault.write(workCurrent, restored.raw);
    await publishActivation(vault, change, restored.screen.generation);
    return restored.screen;
  }
  const screen = await publishWork(config, vault, now);
  if (change) await publishActivation(vault, change, screen.generation);
  return screen;
}

/** 一覧の末尾が新しくても、本人操作そのものは巻き戻さない。 */
export async function recoveryScreen(vault: Vault, generation?: string | null) {
  for (const path of [previous, workCurrent]) {
    const checked = await load(vault, path);
    if (checked && (!generation || checked.screen.generation === generation)) return checked;
  }
}

async function publishWork(config: HubConfig, vault: Vault, now: Date) {
  const view = await collect(config, vault, now);
  const current = await load(vault, workCurrent);
  if (current?.screen.generation === view.generation) return current.screen;
  const last = current ?? await load(vault, previous);
  const slot = last?.index.slot === 'a' ? 'b' : 'a';
  const { screen, files } = documents(view);
  const ref = (name: string) => ({ path: folder(slot) + '/' + name, sha256: hash(files.get(name)!) });
  const index: Manifest = {
    schema_version: 1, slot, head: view.head, generation: view.generation, screen: ref('screen.json'), home: ref('HOME.md'),
    now: Object.fromEntries([...files.keys()].filter(n => n.startsWith('NOW/')).map(n => [n.slice(4, -3), ref(n)])),
  };
  for (const [name, body] of files) await vault.write(ref(name).path, body);
  if (current) await vault.write(previous, current.raw);
  await vault.write(workCurrent, json(index));
  return screen;
}

export async function refreshWork(config: HubConfig): Promise<WorkScreen> {
  const vault = new Vault(config);
  return vault.withLock(() => refreshWorkLocked(config, vault));
}

export async function readWorkScreen(config: HubConfig, purpose: 'display' | 'client' | 'handoff' = 'display') {
  const vault = new Vault(config);
  return vault.withLock(async () => {
    const current = await load(vault, workCurrent);
    const screen = current?.screen ?? (await load(vault, previous))?.screen ?? null;
    const gate = await readActivation(vault);
    const blocked = gate && (gate.mode === 'paused' || gate.mode === 'staging' || gate.generation !== screen?.generation);
    const latest = current && !blocked ? await collect(config, vault, new Date()).catch(() => undefined) : undefined;
    const updating = !latest || latest.generation !== screen?.generation;
    // 停止時に確認した世代だけは端末の復旧確認にも使う。控えの世代やAIへの引き継ぎには適用しない。
    const paused = purpose === 'client' && gate?.mode === 'paused' && gate.generation === current?.screen.generation;
    if (purpose !== 'display' && updating && gate && gate.mode !== 'legacy' && !paused) return { screen: null, updating };
    return { screen, updating };
  });
}
