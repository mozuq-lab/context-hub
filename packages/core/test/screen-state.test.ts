import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { readNowItems, setItemResolution } from '../src/item-resolutions.js';
import { addDays, setItemSchedule, todayIn } from '../src/item-schedules.js';
import { setItemProgress } from '../src/item-progress.js';
import { setItemWait } from '../src/item-waits.js';
import { setItemDelegation } from '../src/item-delegations.js';
import { setItemBlocks } from '../src/item-blocks.js';
import { setItemSomeday } from '../src/item-somedays.js';
import { askItemQuestion } from '../src/item-questions.js';
import { setClientPreferences } from '../src/client-preferences.js';
import { setProjectCurrent } from '../src/project-current.js';
import { setProjectConcerns } from '../src/project-concerns.js';
import { setProjectStatus } from '../src/project-status.js';
import { setRecordRevisit } from '../src/record-revisits.js';
import { buildScreenState, readScreenState, rebuildScreenStateLocked, screenStatePath } from '../src/screen-state.js';
import { intakeFeatures } from '../src/intake.js';
import { hash } from '../src/storage.js';
import { rebuildNow } from '../src/views.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const DAY = 86_400_000;
const summary = (next: string[], open: string[] = [], current = '- [確認済み] 試作が動いた') => `## 現在地\n${current}\n## 次の一手\n${next.map(t => `- ${t}`).join('\n')}\n## 未解決\n${open.map(t => `- ${t}`).join('\n')}`;

async function fixture() {
  const { config, vault } = await workflowSetup(roots), now = new Date(), today = todayIn(config, now), day = (n: number) => addDays(today, n), ago = (n: number) => new Date(now.getTime() - n * DAY).toISOString();
  const project = async (id: string, text?: string, days = 1) => {
    await addProject(config, { id, title: `企画${id}` });
    if (text) { await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: id, occurredAt: ago(days), receivedAt: ago(days), text }); await organize(config, new MockLlm()); }
  };
  const action = async (text: string, scope?: string) => { await capture(config, { source: 'cli', kind: 'action', ...(scope ? { project: scope } : {}), occurredAt: new Date().toISOString(), text }); await organize(config, new MockLlm()); if (!scope) await rebuildDashboard(config, { now }); };
  const key = async (text: string, scope = 'hub') => { const i = (await readNowItems(vault, scope))!.items.find(x => x.text === text); if (!i) throw new Error(`項目がありません: ${text}`); return i.key; };
  const at = async (text: string, scope = 'hub') => ({ projectId: scope, itemKey: await key(text, scope), source: 'cli' });
  const schedule = async (text: string, due: string | null, more: object = {}, scope = 'hub') => setItemSchedule(config, { ...await at(text, scope), due, reviewAfter: null, ...more });
  const names = new Map<string, string>();
  /** 項目キーを本文に置き換えて比べる。 */
  const state = async () => {
    await rebuildDashboard(config, { now });
    for (const scope of ['hub', 'side', 'old', 'rest', '_unassigned']) { const l = await readNowItems(vault, scope); for (const i of [...l?.items ?? [], ...l?.proposals ?? []]) names.set(i.key, i.text); }
    return (await readScreenState(vault))!;
  };
  const texts = (rows: { rows: { item_key: string }[] } | { item_key: string }[]) => (Array.isArray(rows) ? rows : rows.rows).map(r => names.get(r.item_key));
  return { config, vault, now, today, day, ago, project, action, key, at, schedule, state, texts };
}

test('期日が近いもの・取りかかり中・候補を、本人のものだけから決めた順に並べ、明日の分も書く', async () => {
  const { config, now, today, day, project, action, at, schedule, state, texts } = await fixture();
  await project('hub', summary(['[確認済み] AIが拾った行', '[確認済み] 過ぎた', '[確認済み] 目安を過ぎた', '[確認済み] 明日', '[確認済み] 明後日', '[確認済み] 必ず明後日', '[確認済み] 毎日の定例', '[確認済み] 着手中', '[確認済み] 任せた', '[確認済み] 返事待ち']));
  await action('自分で足した', 'hub'); await action('置き場のない行動');
  await schedule('過ぎた', day(-1)); await schedule('目安を過ぎた', day(-1), { firmness: 'soft' }); await schedule('明日', day(1)); await schedule('明後日', day(2)); await schedule('必ず明後日', day(2), { firmness: 'firm' });
  await schedule('毎日の定例', day(1), { repeat: { unit: 'day', every: 1 } }); await schedule('任せた', day(1)); await schedule('返事待ち', day(0));
  await setItemProgress(config, { ...await at('着手中'), progress: { since: today } });
  await setItemDelegation(config, { ...await at('任せた'), delegation: { since: today } });
  await setItemWait(config, { ...await at('返事待ち'), waiting: { since: today } });
  const s = await state(), [first, second] = s.days;
  expect(s.days.map(d => d.on)).toEqual([today, day(1)]);
  expect(first!.today.near.rows.map(r => r.due)).toEqual([day(-1), day(1), day(2)]);
  expect(texts(first!.today.near)).toEqual(['過ぎた', '明日', '必ず明後日']);
  expect(texts(first!.today.doing)).toEqual(['着手中']);
  // 取りかかり中、7日以内の期日、期日のないもの。待っているもの・任せたもの・次の回を待つ定例・AIが拾っただけの行は入れない。
  expect(texts(first!.today.offers)).toEqual(['着手中', '明後日', '自分で足した', '置き場のない行動']);
  // 明日の分では、明日の期日の定例と任せたもの、明後日の期日も近いものになる。
  expect(texts(second!.today.near)[0]).toBe('過ぎた'); expect(texts(second!.today.near).slice(1, 4).sort()).toEqual(['任せた', '明日', '毎日の定例'].sort()); expect(texts(second!.today.near).slice(4).sort()).toEqual(['必ず明後日', '明後日'].sort());
  expect(texts(s.confirm.candidates)).toEqual(['AIが拾った行']);
  expect(s.incomplete).toBeUndefined();
  // 今日の3つに選んだAIの行は、候補から外して本人のものとして並べる。
  await setClientPreferences(config, { source: 'flutter-mac', sourceEventId: 'e1', payload: { schema_version: 1, device: 'mac', groups: { today: { updated_at: now.toISOString(), value: { date: today, picks: [{ project_id: 'hub', item_key: (await at('AIが拾った行')).itemKey, text: 'AIが拾った行' }] } } } } });
  const picked = await state();
  expect(picked.confirm.candidates).toEqual({ total: 0, rows: [] });
  expect(texts(picked.days[0]!.today.offers)).toContain('AIが拾った行');
});

test('まだ決めていないことをまとまりごとに並べ、読み取りだけの行・順番待ち・いつかやるを分ける', async () => {
  const { config, day, project, at, schedule, state, texts } = await fixture();
  await project('hub', summary(['先にやる', '[確認済み] 後でやる'], ['決めること', '期日のある問い', '休ませた問い', '順番待ちの問い', '毎日の問い', 'いつか決める'], '- 確かめていない現在地'));
  await schedule('期日のある問い', day(3)); await schedule('休ませた問い', null, { reviewAfter: day(10) });
  await setItemBlocks(config, { ...await at('順番待ちの問い'), after: [{ projectId: 'hub', itemKey: (await at('後でやる')).itemKey }] });
  await schedule('毎日の問い', day(1), { repeat: { unit: 'day', every: 1 } });
  await setItemSomeday(config, { ...await at('いつか決める'), someday: { since: day(0) } });
  let s = await state();
  expect(texts(s.days[0]!.confirm.open)).toEqual(['期日のある問い', '決めること']);
  expect(s.days[0]!.confirm.open.rows.map(r => r.why)).toEqual(['due', 'project']);
  expect(texts(s.days[0]!.confirm.shelved)).toEqual(['順番待ちの問い', '休ませた問い', '毎日の問い']);
  // 「未確認」の行は、次の一手として読んだものは候補に、現在地として読んだものは読み取りに分ける。
  expect(texts(s.confirm.candidates).sort()).toEqual(['先にやる', '後でやる'].sort());
  expect(texts(s.confirm.readings)).toEqual(['確かめていない現在地']);
  await setItemResolution(config, { ...await at('後でやる'), action: 'resolve' });
  s = await state();
  expect(s.days[0]!.confirm.open.rows[0]!.why).toBe('ready'); expect(texts(s.days[0]!.confirm.open)[0]).toBe('順番待ちの問い');
});

test('続きからは現在地のあるもの・ないもの・止まっているものの順、止まっているプロジェクトは長い順に並べる', async () => {
  const { config, now, project, ago, state } = await fixture();
  await project('hub', summary(['[確認済み] 進める']), 3); await project('old', summary(['[確認済み] 古い行']), 40); await project('rest', summary(['[確認済み] もっと古い行']), 60);
  await project('side'); const memo = await capture(config, { source: 'cli', kind: 'memo', project: 'side', occurredAt: ago(1), receivedAt: ago(1), text: '側の考え' }); await organize(config, new MockLlm());
  await project('empty');
  let s = await state();
  expect(s.days[0]!.today.continues).toEqual([
    { project_id: 'hub', kind: 'summary', stale: false }, { project_id: 'side', kind: 'memo', input_id: memo.inputId, stale: false }, { project_id: 'empty', kind: 'none', stale: false },
    { project_id: 'old', kind: 'summary', stale: true }, { project_id: 'rest', kind: 'summary', stale: true },
  ]);
  expect(s.days[0]!.confirm.stalled.rows.map(r => r.project_id)).toEqual(['rest', 'old']);
  // 現在地を書くと動いたことになり、先頭へ出る。ピン留めは同じ組の中で先に出る。
  await setProjectCurrent(config, { projectId: 'old', base: null, text: '再開した', writtenAt: now.toISOString(), source: 'cli' });
  await setClientPreferences(config, { source: 'flutter-mac', sourceEventId: 'e1', payload: { schema_version: 1, device: 'mac', groups: { pins: { updated_at: now.toISOString(), value: { ids: ['hub'] } } } } });
  await rebuildNow(config, 'old');
  s = await state();
  expect(s.days[0]!.today.continues.slice(0, 2)).toEqual([{ project_id: 'hub', kind: 'summary', stale: false }, { project_id: 'old', kind: 'own', stale: false }]);
  expect(s.days[0]!.confirm.stalled.rows.map(r => r.project_id)).toEqual(['rest']);
});

test('確認に出す、日が来たもの・待っているもの・片付いたかもを並べ、休止中は再開を考える日と質問だけを出す', async () => {
  const { config, vault, now, today, day, project, at, schedule, state, texts } = await fixture();
  await project('hub', summary(['[確認済み] 見直す連絡待ち', '[確認済み] 先の連絡待ち', '[確認済み] 片付いたかもしれない', '[確認済み] 聞かれている'])); await project('rest', summary(['[確認済み] 休む前の行']));
  for (const [text, review] of [['見直す連絡待ち', day(1)], ['先の連絡待ち', day(5)]] as const) { await setItemWait(config, { ...await at(text), waiting: { since: day(-3) } }); await schedule(text, null, { reviewAfter: review }); }
  await setItemDelegation(config, { ...await at('聞かれている'), delegation: { since: today } });
  const asked = await askItemQuestion(config, { ...await at('聞かれている'), question: 'どちらにしますか' });
  const memo = await capture(config, { source: 'cli', kind: 'memo', project: 'hub', occurredAt: now.toISOString(), text: '完了: 片付いたかもしれない' }); await organize(config, new MockLlm());
  await setRecordRevisit(config, { inputId: memo.inputId, on: day(1), source: 'cli' });
  await setProjectConcerns(config, { projectId: 'hub', base: null, concerns: [{ text: '遅れる', weight: 'high', reviewOn: day(1) }], decidedAt: now.toISOString(), source: 'cli' });
  await setProjectStatus(config, { projectId: 'rest', status: 'paused', resumeOn: day(1), expectedHash: hash((await vault.read('10_projects/rest/project.md'))!), source: 'cli' });
  const s = await state(), [first, second] = s.days;
  expect([first!.confirm.wait_checks.total, first!.confirm.resumes.total, first!.confirm.revisits.total, first!.confirm.concerns.total]).toEqual([0, 0, 0, 0]);
  expect(texts(second!.confirm.wait_checks)).toEqual(['見直す連絡待ち']);
  expect(second!.confirm.resumes.rows).toEqual([{ project_id: 'rest' }]); expect(second!.confirm.revisits.rows).toEqual([{ input_id: memo.inputId }]);
  expect(second!.confirm.concerns.rows).toMatchObject([{ project_id: 'hub' }]);
  expect(texts(s.confirm.done)).toEqual(['片付いたかもしれない']);
  expect(s.confirm.questions.rows).toMatchObject([{ scope: 'hub', ask_id: asked.questionId }]);
  expect(first!.today.continues.map(c => c.project_id)).toEqual(['hub']); expect(texts(s.confirm.candidates)).toEqual(['片付いたかもしれない']);
});

test('中身が変わったときだけ書き、読めない記録があれば名前を残して残りで作る', async () => {
  const { config, vault, now, project, state } = await fixture();
  await project('hub', summary(['[確認済み] 進める'])); await project('side', summary(['[確認済み] 側の行']));
  await state(); const raw = await vault.read(screenStatePath);
  await vault.withLock(() => rebuildScreenStateLocked(config, vault, new Date(now.getTime() + 1000)));
  expect(await vault.read(screenStatePath)).toBe(raw);
  expect(raw).not.toContain('進める');
  expect(intakeFeatures(config).screen_state).toEqual({ path: screenStatePath, days: 2 });
  // 日が変われば書き直す。
  await vault.withLock(() => rebuildScreenStateLocked(config, vault, new Date(now.getTime() + DAY)));
  expect((await readScreenState(vault))!.days[0]!.on).toBe(JSON.parse(raw!).days[1].on);
  await vault.write('90_system/now-items/side.json', '{'); await vault.write('90_system/project-concerns/PCN-01J00000000000000000000000.json', '{');
  await vault.write('90_system/wait-replies.json', '{'); await vault.write('90_system/someday-reviews/SDR-01J00000000000000000000000.json', '{'); await vault.write('10_projects/hub/NOW.md', '壊れた');
  const broken = await buildScreenState(config, vault, now);
  expect(broken.incomplete).toEqual(['now-items/side', 'now/hub', 'project-concerns', 'someday-reviews', 'wait-replies']); expect(broken.confirm.candidates.total).toBe(1);
});
