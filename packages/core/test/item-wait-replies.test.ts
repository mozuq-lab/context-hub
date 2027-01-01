import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { ingest, intakeFeatures, readIntakeReceipts } from '../src/intake.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { doctor } from '../src/doctor.js';
import { todayOverview } from '../src/today.js';
import { readNowItems, setItemResolution } from '../src/item-resolutions.js';
import { setItemSchedule } from '../src/item-schedules.js';
import { setItemWait } from '../src/item-waits.js';
import { setPerson } from '../src/people.js';
import { mergeProjects } from '../src/project-merges.js';
import { hash } from '../src/storage.js';
import { ulid } from 'ulid';
import { readEffectiveInputs } from '../src/effective-inputs.js';
import { buildWaitReplies, computeWaitReplies, dismissWaitReply, readWaitReplies, waitRepliesPath } from '../src/item-wait-replies.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const summary = '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] 見積もりを田中さんに頼む\n- [確認済み] 日程を山田さんに聞く\n- [確認済み] 説明を書く';
const clock = new Date('2026-11-20T03:00:00Z');

async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-11-01T00:00:00Z', receivedAt: '2026-11-01T00:00:00Z', text: summary });
  await organize(config, new MockLlm());
  const items = (await readNowItems(vault, 'hub'))!.items;
  const key = (text: string) => items.find(i => i.text === text)!.key;
  return { config, vault, estimate: key('見積もりを田中さんに頼む'), schedule: key('日程を山田さんに聞く') };
}
const memo = (config: Awaited<ReturnType<typeof fixture>>['config'], text: string, at: string) => capture(config, { source: 'cli', occurredAt: at, receivedAt: at, text });

test('相手の名前と項目の語が出てくる、頼んだ日より後のメモを「返事が来たかも」として出し、HOMEの連絡待ちの先頭に置く', async () => {
  const { config, vault, estimate, schedule } = await fixture();
  await setItemWait(config, { projectId: 'hub', itemKey: estimate, waiting: { who: '田中さん', since: '2026-11-05' }, source: 'cli', now: clock });
  await setItemWait(config, { projectId: 'hub', itemKey: schedule, waiting: { who: '山田さん', since: '2026-11-05' }, source: 'cli', now: clock });
  // 頼んだ日より前のメモ・名前だけのメモ・語だけのメモは当たらない。
  await memo(config, '田中さんから見積もりが届いた（古い話）', '2026-11-03T01:00:00Z');
  await memo(config, '田中さんと昼ごはん', '2026-11-10T01:00:00Z');
  await memo(config, '見積もりの書き方を調べた', '2026-11-11T01:00:00Z');
  let built = await computeWaitReplies(config, vault, clock);
  expect(built.replies.replies).toEqual([]);
  // 名前と語の両方が出るメモ。秘密情報らしい文字列は伏せ字を通す。
  const hit = await memo(config, '田中さんから見積もりが届いた。合計は30万円。api_key=sk-abcdefghijklmnopqrstuvwxyz0123456789', '2026-11-12T01:00:00Z');
  built = await computeWaitReplies(config, vault, clock);
  expect(built.replies.replies).toEqual([expect.objectContaining({ project_id: 'hub', item_key: estimate, who: '田中さん', since: '2026-11-05', input_id: hit.inputId, on: '2026-11-12' })]);
  expect(built.replies.replies[0]!.excerpt).toContain('田中さんから見積もりが届いた');
  expect(built.replies.replies[0]!.excerpt).not.toContain('sk-abcdefghijklmnopqrstuvwxyz');

  await rebuildDashboard(config, { now: clock });
  const home = (await vault.read('HOME.md'))!;
  const section = home.slice(home.indexOf('## 連絡待ち'));
  expect(section).toMatch(/^## 連絡待ち（2件）[\s\S]*### 返事が来たかも（1件）\n[^\n]*\n- \[集約ツール\]\([^)]*\) 次の一手: 見積もりを田中さんに頼む（相手: 田中さん・2026-11-05から15日）← 2026-11-12のメモ「田中さんから見積もりが届いた。[^」]*」 IN-/);
  expect(section).toMatch(/### ほかの連絡待ち\n- \[集約ツール\]\([^)]*\) 次の一手: 日程を山田さんに聞く/);
  // 返事が来たかもしれない項目は、ほかの連絡待ちの行には重ねない。
  expect(section.match(/見積もりを田中さんに頼む/g)).toHaveLength(1);
  // アプリが読む一覧。
  expect((await readWaitReplies(vault))!.replies.map(r => r.item_key)).toEqual([estimate]);
  // NOWには候補も相手の名前の欄も載せない（項目の本文はそのまま）。
  expect(await vault.read('10_projects/hub/NOW.md')).not.toContain('返事が来たかも');
  expect(await vault.read('10_projects/hub/NOW.md')).not.toContain('相手: ');
});

test('登録した人の呼び名でも当たり、見直す日が来た連絡待ちは「返事が来たかも」の側にだけ出す', async () => {
  const { config, vault, schedule } = await fixture();
  await setPerson(config, { action: 'add', personId: 'yamada', name: '山田太郎', aliases: ['山田さん', 'やまちゃん'], source: 'cli' });
  await setItemWait(config, { projectId: 'hub', itemKey: schedule, waiting: { who: '山田さん', since: '2026-11-05' }, source: 'cli', now: clock });
  await setItemSchedule(config, { projectId: 'hub', itemKey: schedule, due: null, reviewAfter: '2026-11-15', source: 'cli' });
  await rebuildDashboard(config, { now: clock });
  expect((await vault.read('HOME.md'))!).toContain('### 連絡待ちの確認（1件）');
  const hit = await memo(config, 'やまちゃんから日程の候補が来た', '2026-11-18T01:00:00Z');
  const built = await computeWaitReplies(config, vault, clock);
  expect(built.replies.replies).toEqual([expect.objectContaining({ item_key: schedule, person_id: 'yamada', input_id: hit.inputId })]);
  await rebuildDashboard(config, { now: clock });
  const home = (await vault.read('HOME.md'))!;
  expect(home).not.toContain('### 連絡待ちの確認');
  expect(home).toContain('### 返事が来たかも（1件）');
  // 今日の見通しにも出す。別のAIへ渡すときは、相手の名前と抜き書きを出さない。
  const today = await todayOverview(config, { personal: true, now: clock });
  expect(today).toContain('### 返事が来たかも（1件）');
  expect(today).toContain('「やまちゃんから日程の候補が来た」');
  const shared = await todayOverview(config, { personal: false, now: clock });
  expect(shared).toContain('### 返事が来たかも（1件）');
  expect(shared).not.toContain('やまちゃん');
  expect(shared).not.toContain('相手: 山田さん');
});

test('同じ日は印を付けた後のメモだけ、項目の元のメモ・相手のない印・1文字の相手・片付いた項目は対象外', async () => {
  const { config, vault, estimate, schedule } = await fixture();
  const at = (iso: string) => Date.parse(iso);
  const item = (key: string, waiting: { id: string; since: string; who?: string }) => ({ scope: 'hub', item: { key, section: 'next' as const, label: '', text: key === estimate ? '見積もりを田中さんに頼む' : '日程を山田さんに聞く', input_id: 'IN-01J00000000000000000000000', resolution: null, waiting } });
  const unit = (id: string, text: string, occurredAt: string) => ({ chain: { root: { id, kind: 'memo', occurred_at: occurredAt }, latest: { text } } });
  // ULIDの先頭は時刻（2026-11-10T05:00:00Z）。
  const marked = `WAIT-${encodeTime(at('2026-11-10T05:00:00Z'))}${'0'.repeat(16)}`;
  const sources = (waiting: ReturnType<typeof item>[], memos: ReturnType<typeof unit>[]) => ({ waiting: waiting as never, effective: memos as never, people: [], dismissals: [] });
  const one = buildWaitReplies(config, sources([item(estimate, { id: marked, since: '2026-11-10', who: '田中さん' })], [
    unit('IN-01J00000000000000000000001', '田中さんに見積もりを頼んだ', '2026-11-10T04:00:00Z'),
    unit('IN-01J00000000000000000000002', '田中さんの見積もりが来た', '2026-11-10T06:00:00Z'),
  ]), clock);
  expect(one.replies.map(r => r.input_id)).toEqual(['IN-01J00000000000000000000002']);
  // 元のメモ（項目の根拠）は対象外。
  expect(buildWaitReplies(config, sources([item(estimate, { id: marked, since: '2026-11-01', who: '田中さん' })], [unit('IN-01J00000000000000000000000', '田中さんに見積もりを頼む', '2026-11-12T00:00:00Z')]), clock).replies).toEqual([]);
  // 相手のない印・1文字の相手。
  expect(buildWaitReplies(config, sources([item(estimate, { id: marked, since: '2026-11-01' })], [unit('IN-01J00000000000000000000003', '田中さんの見積もりが来た', '2026-11-12T00:00:00Z')]), clock).replies).toEqual([]);
  expect(buildWaitReplies(config, sources([item(estimate, { id: marked, since: '2026-11-01', who: '田' })], [unit('IN-01J00000000000000000000003', '田中さんの見積もりが来た', '2026-11-12T00:00:00Z')]), clock).replies).toEqual([]);
  // 片付いた項目は候補にしない。
  await setItemWait(config, { projectId: 'hub', itemKey: schedule, waiting: { who: '山田さん', since: '2026-11-05' }, source: 'cli', now: clock });
  await memo(config, '山田さんから日程の返事', '2026-11-18T01:00:00Z');
  expect((await computeWaitReplies(config, vault, clock)).replies.replies).toHaveLength(1);
  await setItemResolution(config, { projectId: 'hub', itemKey: schedule, action: 'resolve', source: 'cli' });
  expect((await computeWaitReplies(config, vault, clock)).replies.replies).toEqual([]);
});

test('「違う」はそのメモについてだけ見送り、別のメモが来れば再び出す。Inputとdoctorにも対応する', async () => {
  const { config, vault, estimate } = await fixture();
  expect(intakeFeatures(config)).toMatchObject({ wait_replies: { max: 10, path: waitRepliesPath } });
  expect(intakeFeatures(config).operations).toContain('item-wait-reply');
  await setItemWait(config, { projectId: 'hub', itemKey: estimate, waiting: { who: '田中さん', since: '2026-11-05' }, source: 'cli', now: clock });
  const first = await memo(config, '田中さんと見積もりの話をした（まだ届いていない）', '2026-11-12T01:00:00Z');
  expect((await computeWaitReplies(config, vault, clock)).replies.replies.map(r => r.input_id)).toEqual([first.inputId]);
  await packet(config, { operation: 'item-wait-reply', action: 'dismiss', project_id: 'hub', item_key: estimate, input_id: first.inputId, confirmed: true }, '');
  expect((await ingest(config)).accepted).toBe(1);
  expect((await readIntakeReceipts(config)).map(r => r.result)).toEqual([expect.objectContaining({ itemKey: estimate, inputId: first.inputId, dismissalId: expect.stringMatching(/^WREP-/) })]);
  expect((await computeWaitReplies(config, vault, clock)).replies.replies).toEqual([]);
  // 同じ組は記録を増やさない。
  expect(await dismissWaitReply(config, { projectId: 'hub', itemKey: estimate, inputId: first.inputId, source: 'cli' })).toMatchObject({ deduped: true });
  // 新しいメモが来れば再び出す。
  const second = await memo(config, '田中さんから見積もりが届いた', '2026-11-15T01:00:00Z');
  expect((await computeWaitReplies(config, vault, clock)).replies.replies.map(r => r.input_id)).toEqual([second.inputId]);
  // 不正な記録はdoctorで示し、HOMEは作る。
  await vault.write('90_system/wait-reply-dismissals/WREP-01J00000000000000000000000.json', '{}');
  expect((await doctor(config)).issues).toContain('連絡待ちの「返事が来たかも」の「違う」の記録が不正です: 90_system/wait-reply-dismissals/WREP-01J00000000000000000000000.json');
  await rebuildDashboard(config, { now: clock });
  expect((await vault.read('HOME.md'))!).toContain('「返事が来たかも」の「違う」の記録を読めません');
});

test('見出しの語では当てず、さかのぼった頼んだ日は日付だけで数え、置き場で絞ってから数える。統合済み・無いプロジェクトの「違う」は断る', async () => {
  const { config, vault, estimate } = await fixture();
  const marked = `WAIT-${encodeTime(Date.parse('2026-11-10T05:00:00Z'))}${'0'.repeat(16)}`;
  const item = (label: string, since: string) => ({ scope: 'hub', item: { key: estimate, section: 'next' as const, label, text: '見積もりを田中さんに頼む', input_id: 'IN-01J00000000000000000000000', resolution: null, waiting: { id: marked, since, who: '田中さん' } } });
  const unit = (id: string, text: string, occurredAt: string) => ({ chain: { root: { id, kind: 'memo', occurred_at: occurredAt }, latest: { text } } });
  const sources = (waiting: ReturnType<typeof item>[], memos: ReturnType<typeof unit>[]) => ({ waiting: waiting as never, effective: memos as never, people: [], dismissals: [] });
  // 「本人が追加: 」の「本人」「追加」は項目の内容ではないので、手がかりにしない。
  expect(buildWaitReplies(config, sources([item('本人が追加: ', '2026-11-01')], [unit('IN-01J00000000000000000000001', '田中さんに追加で本人確認を頼んだ', '2026-11-12T00:00:00Z')]), clock).replies).toEqual([]);
  // 頼んだ日（11-08）を印の日（11-10）よりさかのぼったときは、頼んだ日のメモは含めず、翌日からを数える。
  const back = buildWaitReplies(config, sources([item('', '2026-11-08')], [
    unit('IN-01J00000000000000000000002', '田中さんの見積もりの話（頼んだ日）', '2026-11-08T06:00:00Z'),
    unit('IN-01J00000000000000000000003', '田中さんの見積もりが来た', '2026-11-09T01:00:00Z'),
  ]), clock);
  expect(back.replies.map(r => r.input_id)).toEqual(['IN-01J00000000000000000000003']);
  // 置き場で絞る（今日の見通しのプロジェクト指定）。
  await addProject(config, { id: 'tool', title: '道具' });
  await setItemWait(config, { projectId: 'hub', itemKey: estimate, waiting: { who: '田中さん', since: '2026-11-05' }, source: 'cli', now: clock });
  const hit = await memo(config, '田中さんから見積もりが届いた', '2026-11-12T01:00:00Z');
  expect((await computeWaitReplies(config, vault, clock, { scope: 'hub' })).replies.replies.map(r => r.input_id)).toEqual([hit.inputId]);
  expect((await computeWaitReplies(config, vault, clock, { scope: 'tool' })).replies.replies).toEqual([]);
  expect(await todayOverview(config, { projectId: 'tool', personal: true, now: clock })).not.toContain('返事が来たかも（');
  // 無いプロジェクト・統合済みのプロジェクトには「違う」を記録しない。
  await expect(dismissWaitReply(config, { projectId: 'nope', itemKey: estimate, inputId: hit.inputId, source: 'cli' })).rejects.toThrow('プロジェクトが見つかりません');
  const definition = async (id: string) => hash((await vault.read(`10_projects/${id}/project.md`))!);
  await mergeProjects(config, { fromId: 'tool', intoId: 'hub', fromHash: await definition('tool'), intoHash: await definition('hub'), source: 'cli' });
  await expect(dismissWaitReply(config, { projectId: 'tool', itemKey: estimate, inputId: hit.inputId, source: 'cli' })).rejects.toThrow('統合されています');
});

function encodeTime(ms: number): string {
  const alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
  let out = '';
  for (let i = 0; i < 10; i++) { out = alphabet[ms % 32]! + out; ms = Math.floor(ms / 32); }
  return out;
}

test('0時すぎに付けた連絡待ちは、頼んだ日を暦の日付で書いた前の版の記録でも、付けた後のメモから返事を探す', async () => {
  const at = (value: string) => new Date(`${value}:00+09:00`);
  for (const since of ['2026-11-12', '2026-11-11']) {
    const { config, vault, estimate } = await fixture();
    const id = `WAIT-${ulid(at('2026-11-12T01:00').getTime())}`, item = (await readNowItems(vault, 'hub'))!.items.find(i => i.key === estimate)!;
    const found = async () => buildWaitReplies(config, { waiting: [{ scope: 'hub', item: { ...item, waiting: { id, who: '田中さん', since } } }], effective: await readEffectiveInputs(config), people: [], dismissals: [] }, clock).replies.map(r => r.excerpt);
    await memo(config, '田中さんから見積もり（付ける前）', at('2026-11-12T00:30').toISOString());
    expect(await found()).toEqual([]);
    await memo(config, '田中さんから見積もり（同じ夜）', at('2026-11-12T02:00').toISOString());
    expect(await found()).toEqual(['田中さんから見積もり（同じ夜）']);
  }
});

test('頼んだ日をさかのぼる連絡待ちを明け方に付け直しても、区切りの後に書いた返事の候補は消えない', async () => {
  const at = (value: string) => new Date(`${value}:00+09:00`), { config, vault, estimate } = await fixture();
  const item = (await readNowItems(vault, 'hub'))!.items.find(i => i.key === estimate)!;
  const found = async (markedAt: string) => buildWaitReplies(config, { waiting: [{ scope: 'hub', item: { ...item, waiting: { id: `WAIT-${ulid(at(markedAt).getTime())}`, who: '田中さん', since: '2026-11-11' } } }], effective: await readEffectiveInputs(config), people: [], dismissals: [] }, clock).replies.map(r => r.excerpt);
  await memo(config, '田中さんから見積もり（明け方）', at('2026-11-12T04:10').toISOString());
  // 午前4時の区切りなら、4時すぎは頼んだ日の翌日。付け直した時刻が何時でも、翌日に書いたメモとして出す。
  for (const markedAt of ['2026-11-11T12:00', '2026-11-12T04:30', '2026-11-12T05:59', '2026-11-12T06:00', '2026-11-12T12:00']) expect(await found(markedAt), markedAt).toEqual(['田中さんから見積もり（明け方）']);
});

test('同じ更新で見つかった返事を比較用画面の確認にも載せる', async () => {
  const { refreshWork, readWorkScreen } = await import('../src/work/publication.js');
  const { config, estimate } = await fixture();
  const { todayIn } = await import('../src/day-rule.js');
  const { addDays } = await import('../src/item-schedules.js');
  await setItemWait(config, { projectId: 'hub', itemKey: estimate,
    waiting: { who: '展示係', since: addDays(todayIn(config, clock), -5) }, source: 'cli', now: clock });
  await refreshWork(config);
  const hit = await memo(config, '展示係から見積もりが届いた。', '2026-11-19T03:00:00Z');
  await rebuildDashboard(config, { now: clock });
  expect((await readWorkScreen(config)).screen?.view.confirm.replies.rows).toContainEqual(
    expect.objectContaining({ input_id: hit.inputId, item_key: estimate }));
});
