import { afterEach, describe, expect, test } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultConfig } from '../src/config.js';
import { Vault } from '../src/storage.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { addProject } from '../src/projects.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { rebuildNow } from '../src/views.js';
import { propose } from '../src/approvals.js';
import { readReviewCandidates } from '../src/candidate-review.js';
import { unassignedItemKey } from '../src/unassigned-actions.js';
import { UNASSIGNED_SCOPE, readNowItems, setItemResolution } from '../src/item-resolutions.js';
import { setItemEffort } from '../src/item-efforts.js';
import { POLICY_FOLD_SCOPE, computeFolds, foldText, unfoldItem, type FoldRow } from '../src/item-folds.js';
import { mergeProjects } from '../src/project-merges.js';
import { refusalReason } from '../src/intake/refusals.js';
import { hash } from '../src/storage.js';
import { DEDUPE_GROUP_MAX, applyFoldsOnce, dedupeCheckedPath, dedupeFolds, runItemDedupe, selectDedupeScopes, type DedupeRow } from '../src/item-dedupe.js';
import { runCycle } from '../src/cycle.js';
import type { HubConfig, LlmClient, OrganizeResult } from '../src/types.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))); });
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'ctx-folds-')); roots.push(root);
  const config = defaultConfig(join(root, 'vault'), join(root, 'state')), vault = new Vault(config); await vault.init();
  config.organize.maxItemsPerRun = 100;
  return { config, vault };
}
const result = (extra: Partial<OrganizeResult> = {}): OrganizeResult => ({ category: 'unclassified', summary: 'AIの要約', project_candidates: [], next_action_suggestions: [], extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null, ...extra });
async function memo(config: HubConfig, text: string, at: string, organized: OrganizeResult, extra: { project?: string } = {}): Promise<string> {
  const saved = await capture(config, { source: 'cli', occurredAt: at, text, ...extra });
  await organize(config, new MockLlm([organized]));
  return saved.inputId;
}
const row = (key: string, text: string, at: number, extra: Partial<FoldRow> = {}): FoldRow => ({ key, section: 'next', text, at, ...extra });

describe('同じ文面かの比べ方', () => {
  test('空白・句読点・全角半角・末尾の「する」をそろえ、対象が違う行は別にする', () => {
    expect(foldText('牛乳を買う。')).toBe(foldText('牛乳を買う'));
    expect(foldText('見積もりを確認する')).toBe(foldText('見積もりを 確認'));
    expect(foldText('ＰＤＦを送る')).toBe(foldText('pdfを送る'));
    expect(foldText('TODO: 請求書を出す')).toBe(foldText('請求書を出す'));
    expect(foldText('牛乳を買う')).not.toBe(foldText('卵を買う'));
    expect(foldText('A社に連絡')).not.toBe(foldText('B社に連絡'));
    // 数字の間の記号と、英字の後の「+」「#」は意味を変えるのでそろえない。
    expect(foldText('1/23に請求書を送る')).not.toBe(foldText('12/3に請求書を送る'));
    expect(foldText('1.5kg買う')).not.toBe(foldText('15kg買う'));
    expect(foldText('C++を学ぶ')).not.toBe(foldText('Cを学ぶ'));
    expect(foldText('C#を学ぶ')).not.toBe(foldText('Cを学ぶ'));
    expect(foldText('1/23に送る')).toBe(foldText('1 / 23 に送る。'));
    // 先頭の箇条書きの印・番号・欄の札は比べない（AIが本文に付けることがある）。
    expect(foldText('- [提案] Vault の AGENTS.md を配布元の最新版に揃える。')).toBe(foldText('VaultのAGENTS.mdを配布元の最新版に揃える'));
    expect(foldText('1. 半年先の仕事をどうするか')).toBe(foldText('・半年先の仕事をどうするか？'));
    expect(foldText('【未解決】配布方法を決める')).toBe(foldText('配布方法を決める'));
    expect(foldText('1.5kgの米を買う')).not.toBe(foldText('5kgの米を買う'));
    expect(foldText('[A社] 連絡')).not.toBe(foldText('[B社] 連絡'));
    expect(foldText('(1)の件を確認')).not.toBe(foldText('(2)の件を確認'));
    expect(foldText('1.の手順を直す')).not.toBe(foldText('2.の手順を直す'));
    expect(foldText('① 資料を送る')).toBe(foldText('資料を送る'));
    // 2文字に満たない行はまとめない。
    expect(foldText('。')).toBe('');
    expect(foldText('する')).toBe('');
  });
});

describe('まとめる行の決め方', () => {
  test('同じ文面の行は、本人の行動・次の一手・古い行の順に代表を決め、本人が扱った行はまとめない', () => {
    const rows = [
      row('a', '牛乳を買う', 3), row('b', '牛乳を買う。', 1), row('c', '牛乳を 買う', 2, { section: 'open' }),
      row('d', '牛乳を買う', 5, { own: true }), row('e', '牛乳を買う', 4, { locked: true }), row('f', '牛乳を買う', 6),
    ];
    const folded = computeFolds(rows, [], new Set(['f']));
    // 本人の行動が代表。印の付いた行・分けた行は残す。
    expect(Object.fromEntries(folded.into)).toEqual({ a: 'd', b: 'd', c: 'd' });
    expect(folded.entries.map(e => [e.key, e.into.key, e.source])).toEqual([['b', 'd', 'same-text'], ['a', 'd', 'same-text'], ['c', 'd', 'same-text']]);
  });

  test('本人の問いは、次の一手の行の代表にならない（同じ文面でも、AIの判定でも、別の行を経ても）', () => {
    const rows = [row('q', '配る方法を決める', 9, { section: 'open', own: true }), row('n', '配る方法を決める', 1), row('o', '配る方法を決める。', 2, { section: 'open' }), row('m', '配り方を決める', 3)];
    expect(Object.fromEntries(computeFolds(rows, [{ key: 'm', into: 'q' }], new Set()).into)).toEqual({ o: 'q' });
    expect(Object.fromEntries(computeFolds(rows, [{ key: 'm', into: 'o' }, { key: 'm', into: 'n' }], new Set()).into)).toEqual({ o: 'q' });
  });

  test('完了にした代表には、完了より前の行だけをまとめる。誤りとして外した行は代表にしない', () => {
    const done = { at: new Date(10).toISOString() };
    const folded = computeFolds([row('old', '請求書を出す', 1, { resolution: done }), row('before', '請求書を出す', 5), row('after', '請求書を出す', 20)], [], new Set());
    expect(Object.fromEntries(folded.into)).toEqual({ before: 'old' });
    const excluded = computeFolds([row('x', '請求書を出す', 1, { resolution: { at: new Date(10).toISOString(), action: 'exclude' } }), row('y', '請求書を出す', 5)], [], new Set());
    expect(excluded.into.size).toBe(0);
  });

  test('AIの判定は、まとめ先がまとめられていれば代表までたどり、輪にしない', () => {
    const rows = [row('a', '歯医者を予約する', 1), row('b', '歯医者に電話して予約', 2), row('c', '歯科の予約を取る', 3)];
    const folded = computeFolds(rows, [{ key: 'b', into: 'a' }, { key: 'c', into: 'b' }, { key: 'a', into: 'c' }], new Set());
    expect(Object.fromEntries(folded.into)).toEqual({ b: 'a', c: 'a' });
    expect(folded.entries.every(e => e.source === 'ai')).toBe(true);
    // 分けた行はAIの判定でもまとめない。代表が消えた判定は使わない。
    expect(Object.fromEntries(computeFolds(rows, [{ key: 'b', into: 'a' }, { key: 'c', into: 'z' }], new Set(['b'])).into)).toEqual({});
    // 同じ行への判定が2つあれば、古い方から使えるものを使う（前の代表が消えたら新しい判定）。
    expect(Object.fromEntries(computeFolds(rows, [{ key: 'c', into: 'z' }, { key: 'c', into: 'a' }], new Set()).into)).toEqual({ c: 'a' });
  });

  test('付け替えで片付いた代表の下に入った、解決より後の行はまとめない', () => {
    // CはBへ（AI）、Bは片付いたAへ（同じ文面）。Cは解決より後なので、Aの下に入れない。
    const rows = [row('a', '請求書を出す', 1, { resolution: { at: new Date(100).toISOString() } }), row('b', '請求書を出す。', 50), row('c', '請求書の発行', 200)];
    expect(Object.fromEntries(computeFolds(rows, [{ key: 'c', into: 'b' }], new Set()).into)).toEqual({ b: 'a' });
  });
});

describe('プロジェクト未定の行のまとめ', () => {
  test('別のメモの同じ文面の行を1行にまとめ、分けると元の行へ戻り、二度とまとめない', async () => {
    const { config, vault } = await setup();
    const first = await memo(config, '買い物メモ', '2026-11-01T09:00:00+09:00', result({ next_action_suggestions: ['牛乳を買う'] }));
    const second = await memo(config, 'また買い物', '2026-11-03T09:00:00+09:00', result({ next_action_suggestions: ['牛乳を買う。', '卵を買う'] }));
    await rebuildDashboard(config);
    const items = (await readNowItems(vault, UNASSIGNED_SCOPE))!;
    const kept = unassignedItemKey(first, '牛乳を買う'), member = unassignedItemKey(second, '牛乳を買う。');
    expect(items.items.map(i => i.text)).toEqual(['牛乳を買う。', '卵を買う', '牛乳を買う'].filter(t => t !== '牛乳を買う。'));
    expect(items.folds).toEqual([{ key: member, section: 'next', text: '牛乳を買う。', input_id: second, into: { key: kept, section: 'next', text: '牛乳を買う', input_id: first }, source: 'same-text' }]);
    const actions = JSON.parse((await vault.read('90_system/unassigned-actions.json'))!);
    expect(actions.memos.find((m: { input_id: string }) => m.input_id === second).suggestions).toEqual(['卵を買う']);
    // 完了にすると、まとめた行も一緒に一覧から外れたままになる。
    await setItemResolution(config, { projectId: UNASSIGNED_SCOPE, itemKey: kept, action: 'resolve', source: 'cli' });
    expect((await readNowItems(vault, UNASSIGNED_SCOPE))!.items.filter(i => i.resolution === null).map(i => i.text)).toEqual(['卵を買う']);
    // 分けると元の行へ戻る。
    const unfolded = await unfoldItem(config, { scope: UNASSIGNED_SCOPE, key: member, text: '牛乳を買う。', source: 'cli', sourceEventId: 'unfold-1' });
    expect(unfolded).toMatchObject({ scope: UNASSIGNED_SCOPE, key: member, deduped: false });
    const after = (await readNowItems(vault, UNASSIGNED_SCOPE))!;
    expect(after.folds).toBeUndefined();
    expect(after.items.filter(i => i.resolution === null).map(i => i.text).sort()).toEqual(['卵を買う', '牛乳を買う。'].sort());
    expect(await unfoldItem(config, { scope: UNASSIGNED_SCOPE, key: member, text: '', source: 'cli', sourceEventId: 'unfold-1' })).toMatchObject({ unfoldId: unfolded.unfoldId, deduped: true });
    // 同じ受付IDで別の行を分ける依頼は、理由を付けて断る（再試行しない）。
    const conflict = await unfoldItem(config, { scope: UNASSIGNED_SCOPE, key: kept, text: '', source: 'cli', sourceEventId: 'unfold-1' }).catch(e => e);
    expect(refusalReason(conflict)).toEqual({ code: 'unfold-refused', cause: 'event-conflict' });
    const missing = await unfoldItem(config, { scope: 'nope', key: member, text: '', source: 'cli' }).catch(e => e);
    expect(refusalReason(missing)).toEqual({ code: 'unfold-refused', cause: 'project-missing' });
  });

  test('分けた記録を読めないときは、どの置き場もまとめず、HOMEに示す。本文のない依頼はまとめた行の本文を残す', async () => {
    const { config, vault } = await setup();
    const first = await memo(config, '買い物メモ', '2026-11-01T09:00:00+09:00', result({ next_action_suggestions: ['牛乳を買う'] }));
    const second = await memo(config, 'また買い物', '2026-11-03T09:00:00+09:00', result({ next_action_suggestions: ['牛乳を買う。'] }));
    void first;
    await rebuildDashboard(config);
    expect((await readNowItems(vault, UNASSIGNED_SCOPE))!.folds).toHaveLength(1);
    const member = unassignedItemKey(second, '牛乳を買う。');
    const unfolded = await unfoldItem(config, { scope: UNASSIGNED_SCOPE, key: member, text: '', source: 'cli' });
    expect(JSON.parse((await vault.read(`90_system/unfolds/${unfolded.unfoldId}.json`))!).text).toBe('牛乳を買う。');
    // 分けた記録が壊れると、分けた行をまとめ直さないよう、まとめを止める。
    await vault.write(`90_system/unfolds/${unfolded.unfoldId}.json`, '{');
    await rebuildDashboard(config);
    expect((await readNowItems(vault, UNASSIGNED_SCOPE))!.folds).toBeUndefined();
    const home = (await vault.read('HOME.md'))!;
    expect(home).toContain('分けた行の記録が不正です');
    // モデルも呼ばない。
    const llm: LlmClient = { complete: async () => { throw new Error('呼ばない'); } };
    expect(await runItemDedupe(config, llm)).toMatchObject({ ran: false });
  });
});

describe('プロジェクトのNOWのまとめ', () => {
  test('同じ文面の未解決・提案を外し、NOWの末尾と項目一覧に残す', async () => {
    const { config, vault } = await setup();
    await addProject(config, { id: 'hub', title: '集約ツール' });
    const a = await memo(config, '画面の文言を直す', '2026-11-01T09:00:00+09:00', result({ category: 'task', summary: '画面の文言を直す' }), { project: 'hub' });
    const b = await memo(config, '画面の文言を直す。', '2026-11-02T09:00:00+09:00', result({ category: 'task', summary: '画面の文言を直す。', extracted: { current: [], next: [], open: [{ text: '配布方法を決める', status: 'unverified' }] } }), { project: 'hub' });
    const c = await memo(config, '配布方法', '2026-11-03T09:00:00+09:00', result({ extracted: { current: [], next: [], open: [{ text: '配布方法を 決める', status: 'unverified' }] } }), { project: 'hub' });
    await rebuildNow(config, 'hub');
    const now = (await vault.read('10_projects/hub/NOW.md'))!;
    const proposals = now.slice(now.indexOf('## 提案'), now.indexOf('# 未解決'));
    expect(proposals.match(/画面の文言を直す/g)).toHaveLength(1);
    expect(proposals).toContain(`[${a}]`);
    const open = now.slice(now.indexOf('# 未解決'), now.indexOf('# まとめた似た行'));
    expect(open.match(/配布方法を/g)).toHaveLength(1);
    expect(now).toContain('# まとめた似た行（自動）');
    const items = (await readNowItems(vault, 'hub'))!;
    expect(items.folds!.map(f => [f.section, f.input_id, f.into.input_id, f.source])).toEqual([['open', c, b, 'same-text'], ['proposal', b, a, 'same-text']]);
    expect(items.folds!.find(f => f.section === 'open')!.key).toBe(hash(`hub\nopen\n${c}\n配布方法を 決める`));
    // 代表の行に印を付けても、まとめはそのまま（まとめた行は欄にないので、印は代表の行に付ける）。
    const member = items.folds!.find(f => f.section === 'open')!;
    await setItemEffort(config, { projectId: 'hub', itemKey: member.into.key, effort: 'quick', source: 'cli' });
    expect((await readNowItems(vault, 'hub'))!.folds!.find(f => f.section === 'open')).toBeDefined();
  });

  test('統合元で分けた行は、統合先でもまとめない', async () => {
    const { config, vault } = await setup();
    await addProject(config, { id: 'hub', title: '集約ツール' });
    await addProject(config, { id: 'tool', title: '道具' });
    await memo(config, '一つ目', '2026-11-01T09:00:00+09:00', result({ extracted: { current: [], next: [], open: [{ text: '配布方法を決める', status: 'unverified' }] } }), { project: 'tool' });
    await memo(config, '二つ目', '2026-11-02T09:00:00+09:00', result({ extracted: { current: [], next: [], open: [{ text: '配布方法を決める。', status: 'unverified' }] } }), { project: 'tool' });
    await rebuildNow(config, 'tool');
    const folded = (await readNowItems(vault, 'tool'))!.folds!;
    expect(folded).toHaveLength(1);
    await unfoldItem(config, { scope: 'tool', key: folded[0]!.key, text: '', source: 'cli' });
    expect((await readNowItems(vault, 'tool'))!.folds).toBeUndefined();
    const hashes = async (id: string) => hash((await vault.read(`10_projects/${id}/project.md`))!);
    await mergeProjects(config, { fromId: 'tool', intoId: 'hub', fromHash: await hashes('tool'), intoHash: await hashes('hub'), source: 'cli' });
    await rebuildNow(config, 'hub');
    const merged = (await readNowItems(vault, 'hub'))!;
    expect(merged.folds).toBeUndefined();
    expect(merged.items.filter(i => i.resolution === null).map(i => i.text).sort()).toEqual(['配布方法を決める', '配布方法を決める。'].sort());
  });
});

describe('言い換えの判定（AI）', () => {
  test('新しい行がある置き場だけをモデルへ渡し、組を代表へまとめ、見せた行は次から渡さない', async () => {
    const { config, vault } = await setup();
    await memo(config, '歯医者', '2026-11-01T09:00:00+09:00', result({ next_action_suggestions: ['歯医者を予約する'] }));
    await memo(config, '歯医者2', '2026-11-03T09:00:00+09:00', result({ next_action_suggestions: ['歯医者を予約する（言い換え）', '保険証を探す'] }));
    await rebuildDashboard(config);
    const calls: string[] = [];
    const llm: LlmClient = { complete: async (prompt, opts) => { calls.push(prompt); return new MockLlm().complete(prompt, opts); } };
    expect(await runItemDedupe(config, llm)).toEqual({ ran: true, status: 'done', scopes: 1, rows: 3, folded: 1 });
    expect(calls[0]).toContain('"operation":"dedupe"');
    await rebuildDashboard(config);
    const items = (await readNowItems(vault, UNASSIGNED_SCOPE))!;
    expect(items.items.map(i => i.text).sort()).toEqual(['保険証を探す', '歯医者を予約する'].sort());
    expect(items.folds).toMatchObject([{ text: '歯医者を予約する（言い換え）', into: { text: '歯医者を予約する' }, source: 'ai' }]);
    // 新しい行がなければモデルを呼ばない。
    expect(await runItemDedupe(config, llm)).toMatchObject({ ran: false });
    expect(calls).toHaveLength(1);
    expect(JSON.parse((await vault.read(dedupeCheckedPath))!).keys).toHaveLength(3);
    // 設定で無効にすると呼ばない。
    await memo(config, '歯医者3', '2026-11-04T09:00:00+09:00', result({ next_action_suggestions: ['診察券を探す'] }));
    await rebuildDashboard(config);
    expect(await runItemDedupe({ ...config, dedupe: { enabled: false, timeoutSec: 90, maxRows: 120 } }, llm)).toMatchObject({ ran: false });
    expect(calls).toHaveLength(1);
  });

  test('モデルが失敗しても止めず、見せた記録も残さない。形式に合わない組・置き場をまたぐ組・本人の行動は使わない', async () => {
    const { config, vault } = await setup();
    await memo(config, 'メモ1', '2026-11-01T09:00:00+09:00', result({ next_action_suggestions: ['資料を集める', '資料を集めておく（別の言い方）'] }));
    await rebuildDashboard(config);
    const failing: LlmClient = { complete: async () => { throw new Error('接続できません'); } };
    const now = new Date('2026-11-05T00:00:00Z');
    expect(await runItemDedupe(config, failing, { now })).toMatchObject({ ran: true, status: 'failed', folded: 0 });
    // 見せた記録は残さず、失敗の回数と次に試す日時（1時間後）だけを残す。
    expect(JSON.parse((await vault.read(dedupeCheckedPath))!)).toMatchObject({ keys: [], failures: 1, retry_after: '2026-11-05T01:00:00.000Z' });
    expect((await rebuildDashboard(config, { now })) && (await vault.read('HOME.md'))!).toContain('似た行の判定（AI）が1回続けて失敗しています');
    // 次に試す日時までは呼ばない。続けて失敗すると間を倍にする。成功すると失敗の記録を消す。
    expect(await runItemDedupe(config, failing, { now: new Date('2026-11-05T00:30:00Z') })).toMatchObject({ ran: false });
    expect(await runItemDedupe(config, failing, { now: new Date('2026-11-05T01:00:01Z') })).toMatchObject({ status: 'failed' });
    expect(JSON.parse((await vault.read(dedupeCheckedPath))!)).toMatchObject({ failures: 2, retry_after: '2026-11-05T03:00:01.000Z' });
    expect(await runItemDedupe(config, new MockLlm(), { now: new Date('2026-11-05T04:00:00Z') })).toMatchObject({ status: 'done' });
    expect(JSON.parse((await vault.read(dedupeCheckedPath))!).failures).toBeUndefined();
    const rows = new Map<string, DedupeRow & { fresh: boolean }>([
      ['r1', { scope: 'a', key: 'k1', section: 'next', text: '資料', own: true, locked: false, at: 1, fresh: false }],
      ['r2', { scope: 'a', key: 'k2', section: 'next', text: '資料2', own: false, locked: false, at: 2, fresh: true }],
      ['r3', { scope: 'b', key: 'k3', section: 'next', text: '資料3', own: false, locked: false, at: 3, fresh: true }],
      ['r4', { scope: 'a', key: 'k4', section: 'next', text: '資料4', own: false, locked: true, at: 4, fresh: true }],
    ]);
    expect(dedupeFolds('{"groups":[{"refs":["r2","r1"]},{"refs":["r2","r3"]},{"refs":["r2","r9"]},{"refs":["r1","r4"]}]}', rows)).toEqual([{ scope: 'a', key: 'k2', into: 'k1', text: '資料2', into_text: '資料' }]);
    expect(() => dedupeFolds('組はありません', rows)).toThrow('形式が不正');
    // 本人の問いは次の一手の行の代表にならず、同じ組の未解決の行だけをまとめる。
    const asked = new Map<string, DedupeRow & { fresh: boolean }>((['open', 'next', 'open', 'next'] as const).map((section, i) => [`q${i}`, { scope: 'a', key: `q${i}`, section, text: `問い${i}`, own: i === 0, locked: false, at: i, fresh: i > 0 }]));
    expect(dedupeFolds('{"groups":[{"refs":["q0","q1","q2","q3"]}]}', asked).map(w => [w.key, w.into])).toEqual([['q3', 'q1'], ['q2', 'q0']]);
    // 前に見せた行はまとめない（代表にだけなる）。上限を超える組は使わない。
    const old = new Map([...rows, ['r5', { scope: 'a', key: 'k5', section: 'next' as const, text: '資料5', own: false, locked: false, at: 0, fresh: false }]]);
    expect(dedupeFolds('{"groups":[{"refs":["r5","r2"]}]}', old)).toEqual([{ scope: 'a', key: 'k2', into: 'k5', text: '資料2', into_text: '資料5' }]);
    const many = new Map(Array.from({ length: DEDUPE_GROUP_MAX + 1 }, (_, i) => [`r${i}`, { scope: 'a', key: `k${i}`, section: 'next' as const, text: `行${i}`, own: false, locked: false, at: i, fresh: true }] as const));
    expect(dedupeFolds(JSON.stringify({ groups: [{ refs: [...many.keys()] }] }), many)).toEqual([]);
  });

  test('プロジェクトの提案の行も言い換えの判定に渡し、まとめる', async () => {
    const { config, vault } = await setup();
    await addProject(config, { id: 'hub', title: '集約ツール' });
    const leadInput = await memo(config, '本体を更新して確かめる', '2026-11-01T09:00:00+09:00', result({ category: 'task', summary: '本体を更新して確かめる' }), { project: 'hub' });
    await memo(config, '本体を更新して確かめる（言い換え）', '2026-11-02T09:00:00+09:00', result({ category: 'task', summary: '本体を更新して確かめる（言い換え）' }), { project: 'hub' });
    await rebuildNow(config, 'hub');
    expect((await readNowItems(vault, 'hub'))!.proposals!.map(p => p.text)).toEqual(['本体を更新して確かめる', '本体を更新して確かめる（言い換え）']);
    expect(await runItemDedupe(config, new MockLlm())).toMatchObject({ status: 'done', folded: 1 });
    const items = (await readNowItems(vault, 'hub'))!;
    expect(items.proposals!.map(p => p.text)).toEqual(['本体を更新して確かめる']);
    expect(items.folds).toMatchObject([{ section: 'proposal', text: '本体を更新して確かめる（言い換え）', into: { section: 'proposal', text: '本体を更新して確かめる' }, source: 'ai' }]);
    const now = (await vault.read('10_projects/hub/NOW.md'))!;
    expect(now.slice(now.indexOf('## 提案'), now.indexOf('# まとめた似た行')).match(/本体を更新して確かめる/g)).toHaveLength(1);
    // 代表の提案を「やることに確定」しても、言い換えの行は提案に戻らず、行動へまとめたまま。
    await capture(config, { source: 'cli', kind: 'action', project: 'hub', occurredAt: '2026-11-03T00:00:00Z', text: '本体を更新する', meta: { action_from_input: leadInput, action_from_text: '本体を更新して確かめる' } });
    await rebuildNow(config, 'hub');
    const after = (await readNowItems(vault, 'hub'))!;
    expect(after.proposals).toBeUndefined();
    expect(after.folds).toMatchObject([{ section: 'proposal', text: '本体を更新して確かめる（言い換え）', into: { section: 'next', text: '本体を更新する' }, source: 'ai' }]);
  });

  test('上限を超える置き場は、新しい行と新しい方の行から上限まで渡す', () => {
    const rows: DedupeRow[] = Array.from({ length: 6 }, (_, i) => ({ scope: 'hub', key: `k${i}`, section: 'next', text: `行${i}`, own: false, locked: false, at: i }));
    const chosen = selectDedupeScopes(new Map([['hub', rows], ['_unassigned', rows.slice(0, 1)]]), new Set(['hub:k0', 'hub:k1', 'hub:k2', 'hub:k3']), 3);
    expect(chosen).toHaveLength(1);
    expect(chosen[0]!.rows.map(r => [r.key, r.fresh])).toEqual([['k3', false], ['k4', true], ['k5', true]]);
  });

  test('cycleは初回にNOWを作り直して同じ文面をまとめ、言い換えはモデルの判定でまとめる', async () => {
    const { config, vault } = await setup();
    await addProject(config, { id: 'hub', title: '集約ツール' });
    await memo(config, '一つ目', '2026-11-01T09:00:00+09:00', result({ extracted: { current: [], next: [], open: [{ text: '配布方法を決める', status: 'unverified' }] } }), { project: 'hub' });
    await memo(config, '二つ目', '2026-11-02T09:00:00+09:00', result({ extracted: { current: [], next: [], open: [{ text: '配布方法を決める（言い換え）', status: 'unverified' }] } }), { project: 'hub' });
    const cycled = await runCycle(config, new MockLlm());
    expect(cycled.dedupe).toMatchObject({ ran: true, status: 'done', folded: 1 });
    expect((await readNowItems(vault, 'hub'))!.items.filter(i => i.resolution === null).map(i => i.text)).toEqual(['配布方法を決める']);
    expect(await applyFoldsOnce(config)).toBe(false);
  });
});

describe('確認待ちの方針の候補のまとめ', () => {
  test('同じ文面の確認待ちの候補を代表の候補へまとめ、分けると戻す', async () => {
    const { config, vault } = await setup();
    const first = await propose(config, { claim: '週末は仕事の連絡を見ない', kind: 'preference' });
    const second = await propose(config, { claim: '週末は、仕事の連絡を見ない。', kind: 'preference' });
    const other = await propose(config, { claim: '平日は8時に始める', kind: 'preference' });
    const items = await readReviewCandidates(config);
    const byId = new Map(items.map(i => [i.id, i]));
    expect(byId.get(second.candidateId)!.foldedInto).toBe(first.candidateId);
    expect(byId.get(first.candidateId)!.folded).toEqual([{ id: second.candidateId, source: 'same-text' }]);
    expect(byId.get(other.candidateId)!.foldedInto).toBeUndefined();
    // HOMEには代表の候補だけを並べ、まとめた候補を添える。
    await rebuildDashboard(config);
    const home = (await vault.read('HOME.md'))!;
    expect(home).toContain('ほぼ同じ候補1件をまとめています');
    expect(home.match(/週末は、仕事の連絡を見ない。\]\(/g)).toBeNull();
    await unfoldItem(config, { scope: POLICY_FOLD_SCOPE, key: second.candidateId, text: '', source: 'cli' });
    expect((await readReviewCandidates(config)).find(i => i.id === second.candidateId)!.foldedInto).toBeUndefined();
  });
});
