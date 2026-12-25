import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { packet, workflowSetup } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { ingest, readIntakeReceipts } from '../src/intake.js';
import { doctor } from '../src/doctor.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { readNowItems, setItemResolution } from '../src/item-resolutions.js';
import { addDays, todayIn } from '../src/item-schedules.js';
import { setItemOptions } from '../src/item-options.js';
import { answerDecisionCheck } from '../src/item-decision-checks.js';
import { mergeProjects } from '../src/project-merges.js';
import { context, resume } from '../src/retrieve.js';
import { DECISIONS_RECENT, REPEAT_SIMILARITY_THRESHOLD, buildDecisions, decisionMarkPath, decisionText, decisionsPath, decisionsSchema, findRepeats, questionSimilarity, readDecisionMarks, readProjectDecisions, repeatText, setDecisionMark } from '../src/decisions.js';
import type { HubConfig } from '../src/types.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const choices = [{ label: 'ストアで配る', cons: '審査に時間がかかる' }, { label: '直接渡す', pros: 'すぐ渡せる' }, { label: 'まだ配らない' }];
let day = 0;
/** 未解決を並べた作業要約を1件足して整理する（発生日時は1日ずつ進める）。 */
async function report(config: HubConfig, ...open: string[]) {
  const at = new Date(Date.parse('2026-10-01T00:00:00Z') + ++day * 86_400_000).toISOString();
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: at, receivedAt: at, text: `## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] 説明を書く\n## 未解決\n${open.map(t => `- ${t}`).join('\n')}` });
  await organize(config, new MockLlm());
}
async function fixture(...open: string[]) {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await report(config, ...open);
  const item = async (text: string) => (await readNowItems(vault, 'hub'))!.items.find(i => i.text === text && i.resolution === null)!;
  const resolve = async (text: string, extra: { decision?: { chosen: string; reason?: string }; checkOn?: string } = {}) => (await setItemResolution(config, { projectId: 'hub', itemKey: (await item(text)).key, action: 'resolve', source: 'cli', ...extra })).resolutionId;
  /** 選択肢から「直接渡す」に決める。 */
  const decide = async (text: string, chosen = '直接渡す') => {
    await setItemOptions(config, { projectId: 'hub', itemKey: (await item(text)).key, options: choices, source: 'cli' });
    return resolve(text, { decision: { chosen, reason: '早く試せる' } });
  };
  return { config, vault, item, resolve, decide, read: () => readProjectDecisions(config, vault, 'hub') };
}

test('選択肢から決めた未解決と答え合わせを付けた未解決が一覧に入り、ふつうに解決したものは本人が入れると加わる', async () => {
  const { config, vault, item, resolve, decide, read } = await fixture('配布方法が決まっていない', '名前が決まっていない', '会場をどこにするか');
  const today = todayIn(config.timezone), checkOn = addDays(today, 30);
  const chosen = await decide('配布方法が決まっていない'), checked = await resolve('名前が決まっていない', { checkOn }), key = (await item('会場をどこにするか')).key, plain = await resolve('会場をどこにするか');
  let list = await read();
  // 新しい順。
  expect(list.current.map(d => d.resolution_id)).toEqual([checked, chosen]);
  expect(list.current[1]).toMatchObject({ question: '配布方法が決まっていない', decided_on: today, chosen: '直接渡す', reason: '早く試せる', passed: ['ストアで配る', 'まだ配らない'] });
  expect(list.current[0]).toMatchObject({ check: { state: 'waiting', check_on: checkOn } });
  expect(list.plain).toEqual([{ resolution_id: plain, item_key: key, question: '会場をどこにするか', decided_on: today }]);
  expect(decisionText(list.current[1]!, true)).toBe(`${today} 配布方法が決まっていない → 「直接渡す」（理由: 早く試せる）。見送った案: ストアで配る・まだ配らない`);
  expect(decisionText(list.current[1]!, false)).toBe(`${today} 配布方法が決まっていない（決めています）`);

  await answerDecisionCheck(config, { projectId: 'hub', itemKey: list.current[0]!.item_key, resolutionId: checked, outcome: 'good', note: '覚えてもらえた', source: 'cli' });
  const added = await setDecisionMark(config, { projectId: 'hub', resolutionId: plain, action: 'include', source: 'cli' });
  // 重ねた操作は記録を増やさない。
  expect(await setDecisionMark(config, { projectId: 'hub', resolutionId: plain, action: 'include', source: 'cli' })).toEqual({ ...added, deduped: true });
  list = await read();
  expect(list.current.map(d => d.resolution_id)).toEqual([plain, checked, chosen]);
  expect(list.current[1]!.check).toEqual({ state: 'good', check_on: checkOn, note: '覚えてもらえた', answered_on: today });
  expect(decisionText(list.current[1]!, true)).toContain('解決にした。答え合わせ: よかった（覚えてもらえた）');
  expect(list.plain).toEqual([]);
  // 一覧から外すと、ふつうに解決したものの側へ戻る。
  await setDecisionMark(config, { projectId: 'hub', resolutionId: chosen, action: 'exclude', source: 'cli' });
  list = await read();
  expect(list.current.map(d => d.resolution_id)).toEqual([plain, checked]);
  expect(list.plain.map(d => d.resolution_id)).toEqual([chosen]);

  // アプリが読む一覧は、操作のたびに書き直してある。
  const file = decisionsSchema.parse(JSON.parse((await vault.read(decisionsPath))!));
  expect(file.projects).toMatchObject([{ project_id: 'hub', total: 2, redecided_total: 0, plain_total: 1 }]);
  await rebuildDashboard(config);
  expect(decisionsSchema.parse(JSON.parse((await vault.read(decisionsPath))!))).toEqual(file);
});

test('前に決めた問いと似た未解決を示し、「別の問い」で消え、新しい報告で項目が変わっても同じ本文なら返事を使い続ける', async () => {
  const { config, vault, item, decide, read } = await fixture('配布方法が決まっていない', '料金が決まっていない');
  const first = await decide('配布方法が決まっていない');
  expect((await read()).repeats).toEqual([]);
  await report(config, '配布方法をどうするか', '料金が決まっていない');
  const open = await item('配布方法をどうするか');
  const [repeat, ...rest] = (await read()).repeats;
  expect(rest).toEqual([]);
  expect(repeat).toMatchObject({ project_id: 'hub', item_key: open.key, state: 'new', decision: { resolution_id: first, chosen: '直接渡す' } });
  const today = todayIn(config.timezone);
  expect(repeatText(repeat!, addDays(today, 95), true)).toBe(`前に決めています: 「直接渡す」（${today}・3か月前）`);
  expect(repeatText(repeat!, today, false)).not.toContain('直接渡す');

  await setDecisionMark(config, { projectId: 'hub', resolutionId: first, action: 'different', itemKey: open.key, source: 'cli' });
  expect((await read()).repeats).toEqual([]);
  // 同じ本文の未解決が新しい作業要約で届くと項目のキーは変わるが、返事は引き継ぐ。
  const marks = (await readDecisionMarks(vault)).records, { current } = await read();
  expect(findRepeats('hub', [{ ...open, key: 'a'.repeat(64) }], current, marks)).toEqual([]);
  expect(findRepeats('hub', [{ ...open, key: 'a'.repeat(64) }], current, [])).toMatchObject([{ state: 'new' }]);
  await report(config, '配布方法をどうするか');
  expect((await read()).repeats).toEqual([]);
  // 考え直すと返事を変えられる。
  await setDecisionMark(config, { projectId: 'hub', resolutionId: first, action: 'revisit', itemKey: open.key, source: 'cli' });
  expect((await read()).repeats.map(r => r.state)).toContain('revisiting');
});

test('考え直して決め直すと、前の結論に決め直した日が付き、一覧では今の結論だけを前に出す', async () => {
  const { config, item, resolve, decide, read } = await fixture('配布方法が決まっていない');
  const today = todayIn(config.timezone), first = await decide('配布方法が決まっていない');
  await report(config, '配布方法をどうするか');
  await setDecisionMark(config, { projectId: 'hub', resolutionId: first, action: 'revisit', itemKey: (await item('配布方法をどうするか')).key, source: 'cli' });
  expect((await read()).current.map(d => d.resolution_id)).toEqual([first]);
  // 選択肢を使わずに解決にしても、決め直したものは決めたことに入る。
  const second = await resolve('配布方法をどうするか');
  let list = await read();
  expect(list.current.map(d => d.resolution_id)).toEqual([second]);
  expect(list.redecided).toMatchObject([{ resolution_id: first, chosen: '直接渡す', redecided: { resolution_id: second, on: today } }]);
  expect(decisionText(list.redecided[0]!, true)).toContain(`（${today}に決め直した）`);

  // 決め直した問いを未解決に戻すと、前の結論が今の結論に戻る。
  const key = list.current[0]!.item_key;
  await setItemResolution(config, { projectId: 'hub', itemKey: key, action: 'reopen', source: 'cli' });
  list = await read();
  expect(list.current.map(d => d.resolution_id)).toEqual([first]);
  expect(list.redecided).toEqual([]);
  // もう一度決めると、また入れ替わる。間の結論も「決め直した」側に残る。
  const third = await decide('配布方法をどうするか', 'ストアで配る');
  list = await read();
  expect(list.current.map(d => d.resolution_id)).toEqual([third]);
  expect(list.redecided.map(d => d.resolution_id)).toEqual([second, first]);
});

test('「考え直す」は次の決め直し1回だけに効き、取り消すと前の結論のまま解決にできる', async () => {
  const { config, item, resolve, decide, read } = await fixture('配布方法が決まっていない'), first = await decide('配布方法が決まっていない'), again = '配布方法をどうするか';
  const reply = async (action: 'revisit' | 'keep', resolutionId: string) => setDecisionMark(config, { projectId: 'hub', resolutionId, action, itemKey: (await item(again)).key, source: 'cli' });
  /** 解決にした後に起きたこととして、同じ問いがまた出る。 */
  const appear = async () => {
    const at = new Date().toISOString();
    await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: at, receivedAt: at, text: `## 未解決\n- ${again}` });
    await organize(config, new MockLlm());
  };
  await report(config, again);
  await reply('revisit', first);
  // 考え直すのをやめて解決にしたら、前の結論が今の結論のまま。
  await reply('keep', first);
  expect((await read()).repeats.map(r => r.state)).toEqual(['new']);
  await resolve(again);
  expect(await read()).toMatchObject({ current: [{ resolution_id: first }], redecided: [] });
  // 受付はパス順なので、解決の報告が先に処理されても、続けて届いたkeepで前の結論のままにする。
  await appear();
  await reply('revisit', first);
  const key = (await item(again)).key;
  await resolve(again);
  await setDecisionMark(config, { projectId: 'hub', resolutionId: first, action: 'keep', itemKey: key, source: 'cli' });
  expect(await read()).toMatchObject({ current: [{ resolution_id: first }], redecided: [] });
  // 決め直した後に同じ問いがまた出て、ふつうに解決にしても、決め直しとして扱わない。
  await appear();
  await reply('revisit', first);
  const decidedKey = (await item(again)).key, second = await decide(again, 'ストアで配る');
  // 選択肢から新しい結論に決めた後のkeepは、その結論を消すことになるので断る。
  await expect(setDecisionMark(config, { projectId: 'hub', resolutionId: first, action: 'keep', itemKey: decidedKey, source: 'cli' })).rejects.toMatchObject({ reason: { code: 'item-closed' } });
  await appear();
  expect((await read()).repeats).toMatchObject([{ state: 'new', decision: { resolution_id: second } }]);
  await resolve(again);
  expect(await read()).toMatchObject({ current: [{ resolution_id: second }], redecided: [{ resolution_id: first, redecided: { resolution_id: second } }] });
});

test('「別の問い」の返事は前の問いを決め直しても効き、休止中のプロジェクトでは似た未解決を示さない', async () => {
  const { config, vault, item, resolve, decide, read } = await fixture('配布方法が決まっていない', '配布方法をどうするか');
  const first = await decide('配布方法が決まっていない'), { item_key } = (await read()).current[0]!;
  expect((await read()).repeats).toHaveLength(1);
  const { setProjectStatus } = await import('../src/project-status.js'), { hash } = await import('../src/storage.js');
  const status = async (to: 'paused' | 'active') => setProjectStatus(config, { projectId: 'hub', status: to, expectedHash: hash((await vault.read('10_projects/hub/project.md'))!), source: 'cli' });
  await status('paused');
  expect((await read()).repeats).toEqual([]);
  await status('active');
  await setDecisionMark(config, { projectId: 'hub', resolutionId: first, action: 'different', itemKey: (await item('配布方法をどうするか')).key, source: 'cli' });
  await setItemResolution(config, { projectId: 'hub', itemKey: item_key, action: 'reopen', source: 'cli' });
  await resolve('配布方法が決まっていない', { decision: { chosen: 'ストアで配る' } });
  expect((await read()).repeats).toEqual([]);
});

test('資料に載せる問いは、切る前に伏せ字をかける', async () => {
  const secret = `ghp_${'a1B2c3D4e5'.repeat(4).slice(0, 36)}`, question = `${'あ'.repeat(175)} ${secret} を使う`;
  const { config, resolve } = await fixture('配布方法が決まっていない');
  // 伏せ字を止めていた間に整理した項目。
  await report({ ...config, privacy: { redactSecrets: false, patterns: [] } } as unknown as HubConfig, question);
  await resolve(question, { checkOn: addDays(todayIn(config.timezone), 30) });
  const section = (await resume(config, 'hub', { personal: false })).split('# 決めたこと')[1]!;
  expect(section).toContain('ああ');
  expect(section).not.toContain('ghp_');
});

test('未解決に戻した問いは一覧から外れ、決めたことには入れられない', async () => {
  const { config, item, resolve, decide, read } = await fixture('配布方法が決まっていない', '名前が決まっていない');
  const decided = await decide('配布方法が決まっていない'), plain = await resolve('名前が決まっていない');
  const { current, plain: rest } = await read();
  await setItemResolution(config, { projectId: 'hub', itemKey: current[0]!.item_key, action: 'reopen', source: 'cli' });
  await setItemResolution(config, { projectId: 'hub', itemKey: rest[0]!.item_key, action: 'reopen', source: 'cli' });
  expect(await read()).toMatchObject({ current: [], redecided: [], plain: [], repeats: [] });
  await expect(setDecisionMark(config, { projectId: 'hub', resolutionId: plain, action: 'include', source: 'cli' })).rejects.toMatchObject({ reason: { code: 'decision-mark-refused', cause: 'reopened' } });
  await expect(setDecisionMark(config, { projectId: 'hub', resolutionId: 'RES-01JABCDEFGHJKMNPQRSTVWXYZ0', action: 'include', source: 'cli' })).rejects.toMatchObject({ reason: { cause: 'missing' } });
  await expect(setDecisionMark(config, { projectId: 'hub', resolutionId: decided, action: 'different', itemKey: 'f'.repeat(64), source: 'cli' })).rejects.toMatchObject({ reason: { code: 'item-missing' } });
  // 項目を指定する操作としない操作を取り違えない。
  await expect(setDecisionMark(config, { projectId: 'hub', resolutionId: decided, action: 'different', source: 'cli' })).rejects.toThrow();
  await expect(setDecisionMark(config, { projectId: 'hub', resolutionId: decided, action: 'include', itemKey: (await item('名前が決まっていない')).key, source: 'cli' })).rejects.toThrow();
});

test('統合したプロジェクトの決めたことは、統合先の一覧に入り、統合先の未解決と比べる', async () => {
  const { config, vault, decide } = await fixture('配布方法が決まっていない');
  const first = await decide('配布方法が決まっていない');
  await addProject(config, { id: 'next', title: '次のツール' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'next', occurredAt: '2026-11-20T00:00:00Z', receivedAt: '2026-11-20T00:00:00Z', text: '## 未解決\n- 配布方法をどうするか' });
  await organize(config, new MockLlm());
  // 別のプロジェクトの決めたこととは比べない。
  expect((await buildDecisions(config, vault)).decisions.repeats).toEqual([]);
  const { readProjectCatalog } = await import('../src/knowledge-scope.js');
  const hashes = Object.fromEntries((await readProjectCatalog(vault)).map(p => [p.id, p.hash]));
  await mergeProjects(config, { fromId: 'hub', intoId: 'next', fromHash: hashes.hub!, intoHash: hashes.next!, source: 'cli' });
  const { decisions } = await buildDecisions(config, vault);
  expect(decisions.projects.map(p => [p.project_id, p.decisions.map(d => d.resolution_id)])).toEqual([['next', [first]]]);
  expect(decisions.repeats).toMatchObject([{ project_id: 'next', state: 'new', decision: { resolution_id: first } }]);
});

test('似た問いは、同じことを聞いている組だけを拾い、言い回しだけが同じ組・聞いていることが違う組は拾わない', () => {
  const same: [string, string][] = [
    ['配布方法が決まっていない', '配布方法をどうするか'], ['料金をどうするか', '料金が未定'], ['会場をどこにするか', '会場はどこがよいか'], ['バックアップ先をどこに置くか', 'バックアップの置き場所をどこにするか'],
    ['ログイン方法をメールにするかSNSにするか', 'ログインはメールかSNSか決める'], ['発表の順番をどうするか', '発表の順番を決める必要がある'], ['定例の曜日を決める', '定例の曜日をいつにするか'],
    ['データベースはSQLiteでよいか', 'データベースにSQLiteを使うかどうか'], ['βテストの参加者をどう集めるか', 'βテストの参加者の集め方が決まっていない'],
  ];
  const different: [string, string][] = [
    ['料金を上げるか', '料金を下げるか'], ['発表資料を英語にするか', '発表資料を日本語にするか'], ['会場の予約をどうするか', '会場の予約日をどうするか'],
    ['配布方法が決まっていない', '料金が決まっていない'], ['会場が決まっていない', '会費が決まっていない'], ['発表の順番をどうするか', '発表の時間をどうするか'], ['βテストの参加者をどう集めるか', 'βテストの期間をどうするか'],
    ['アプリの名前をどうするか', 'アプリの配布方法をどうするか'], ['ログイン方法をどうするか', 'ログイン画面の色をどうするか'], ['来週の打ち合わせの場所', '来週の打ち合わせの議題'], ['請求書の宛名をどうするか', '請求書の締め日をどうするか'],
    ['Android版の公開日', 'Mac版の公開日'], ['資料の印刷部数をどうするか', '資料の印刷業者をどうするか'], ['1章の締切をどうするか', '2章の締切をどうするか'], ['', '配布方法'], ['どうする？', 'いつ？'],
  ];
  for (const [a, b] of same) expect(questionSimilarity(a, b), `${a} / ${b}`).toBeGreaterThanOrEqual(REPEAT_SIMILARITY_THRESHOLD);
  for (const [a, b] of different) expect(questionSimilarity(a, b), `${a} / ${b}`).toBeLessThan(REPEAT_SIMILARITY_THRESHOLD);
});

test('別のAIが作業の前に読む資料には直近5件までを載せ、整理用のモデルへ渡すNOWには載せない', async () => {
  const names = ['配布方法', '会場', '料金', '宛名', '曜日', '題名'].map(n => `${n}が決まっていない`);
  const { config, vault, decide } = await fixture(...names);
  expect(await resume(config, 'hub')).not.toContain('決めたこと');
  for (const n of names) await decide(n);
  const text = await resume(config, 'hub');
  expect(text).toContain(`# 決めたこと（直近${DECISIONS_RECENT}件）`);
  expect(text).toContain('題名が決まっていない → 「直接渡す」（理由: 早く試せる）');
  expect(text).toContain('ほか1件');
  expect(text).not.toContain('配布方法が決まっていない →');
  expect(await context(config, 'hub')).toContain('題名が決まっていない → 「直接渡す」');
  // 個人のメモを渡さないときは、問いと決めた日だけ。
  const limited = await resume(config, 'hub', { personal: false });
  expect(limited).toContain('題名が決まっていない（決めています）');
  for (const word of ['直接渡す', '早く試せる', 'ストアで配る']) expect(limited).not.toContain(word);
  expect(await vault.read('10_projects/hub/NOW.md')).not.toContain('早く試せる');
});

test('受付ファイルの依頼を反映し、断る理由を残し、不正な記録はdoctorとHOMEで示す', async () => {
  const { config, vault, item, decide } = await fixture('配布方法が決まっていない');
  const first = await decide('配布方法が決まっていない');
  await report(config, '配布方法をどうするか');
  const key = (await item('配布方法をどうするか')).key;
  const send = async (fields: Record<string, unknown>) => { await packet(config, { source: 'flutter', operation: 'item-decision-mark', project_id: 'hub', resolution_id: first, confirmed: true, ...fields }, ''); return ingest(config); };
  expect(await send({ action: 'revisit', item_key: key })).toMatchObject({ accepted: 1 });
  expect((await readIntakeReceipts(config)).find(r => r.operation === 'item-decision-mark')!.result).toMatchObject({ projectId: 'hub', resolutionId: first, action: 'revisit', deduped: false });
  // 項目のない返事・項目のある出し入れ・確認のない依頼は形式で断る。
  expect(await send({ action: 'different' })).toMatchObject({ accepted: 0, rejected: 1 });
  expect(await send({ action: 'include', item_key: key })).toMatchObject({ accepted: 0 });
  expect(await send({ action: 'include', resolution_id: 'RES-01JABCDEFGHJKMNPQRSTVWXYZ0' })).toMatchObject({ accepted: 0 });
  const errors = (await Promise.all((await vault.files('90_system/intake-errors')).map(p => vault.read(p)))).join('\n');
  expect(errors).toContain('decision-mark-refused');

  const broken = decisionMarkPath('DMK-01JABCDEFGHJKMNPQRSTVWXYZ9');
  await vault.write(broken, '{"schema_version":1}');
  expect((await readDecisionMarks(vault)).problems).toEqual([broken]);
  expect((await doctor(config)).issues.join('\n')).toContain(broken);
  await rebuildDashboard(config);
  expect(await vault.read('HOME.md')).toContain(broken);
});
