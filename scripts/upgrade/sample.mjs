// 前の版の本体で、見本のVaultを作る（upgrade-check.mjsが別プロセスで動かす）。
//   node scripts/upgrade/sample.mjs <前の版のpackages/core/dist/index.js> <作業フォルダー>
// 記録はすべて架空のもの。モデルはMockLlmだけを使い、外部には接続しない。
// 前の版の関数に頼りすぎないよう、依頼は受付ファイル（Input/REQ-*.md）を置いてcycleで受け付けさせる。使う依頼は、その版の
// 機能一覧（90_system/intake-features.json）にある種類だけ。受付の種類を足したら、項目や記録が増えるものはここにも代表の依頼を足す。
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, utimes, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [corePath, root] = process.argv.slice(2);
const core = await import(pathToFileURL(corePath).href);
const vaultPath = join(root, 'vault'), config = core.defaultConfig(vaultPath, join(root, 'state'));
await mkdir(config.stateDir ?? join(root, 'state'), { recursive: true });
await new core.Vault(config).init();
const llm = new core.MockLlm(), DAY = 86_400_000;
const read = async path => { try { return await readFile(join(vaultPath, path), 'utf8'); } catch { return undefined; } };
const digest = text => createHash('sha256').update(text).digest('hex');
/** 今日からの日数の暦日（日本時間）。 */
const day = n => new Intl.DateTimeFormat('sv-SE', { timeZone: config.timezone }).format(new Date(Date.now() + n * DAY));
const at = n => new Date(Date.now() + n * DAY).toISOString();

let features = {}, count = 0;
const skipped = new Set();
/** この版が対応していれば、受付ファイルを1つ置く。needsは、依頼の種類のほかに要る機能（メモに付ける欄）。 */
async function put(fields, text = '', needs) {
  const operation = fields.operation ?? 'capture';
  if (features.operations && !features.operations.includes(operation)) { skipped.add(operation); return undefined; }
  if (needs && !(features.capture_fields ?? []).includes(needs)) { skipped.add(`capture.${needs}`); return undefined; }
  const id = `REQ-${String(++count).padStart(32, '0')}`;
  const meta = { schema_version: 1, request_id: id, operation, source: 'flutter', occurred_at: at(0), ...(operation === 'capture' && !fields.kind ? { kind: 'memo' } : {}), ...fields };
  await writeFile(join(vaultPath, 'Input', `${id}.md`), `---\n${JSON.stringify(meta)}\n---\n${text}`);
  return id;
}
/** 同期中の書きかけとして後回しにされないよう、受付ファイルを少し前に書いたことにする。 */
async function settle() {
  const past = new Date(Date.now() - 60_000);
  for (const name of await readdir(join(vaultPath, 'Input'))) if (name.endsWith('.md')) await utimes(join(vaultPath, 'Input', name), past, past);
}
async function cycle() {
  await settle();
  const result = await core.runCycle(config, llm);
  if (result.intake.rejected || result.organize.failed) {
    const errors = [];
    for (const name of await readdir(join(vaultPath, '90_system/intake-errors')).catch(() => [])) if (name.endsWith('.json')) errors.push(await read(`90_system/intake-errors/${name}`));
    throw new Error(`見本の依頼が前の版で断られました（受付の拒否 ${result.intake.rejected}件・整理の失敗 ${result.organize.failed}件）。scripts/upgrade/sample.mjsの依頼を確かめてください\n${errors.join('\n')}`);
  }
  features = JSON.parse((await read('90_system/intake-features.json')) ?? '{}');
}
const LOOSE = '_unassigned';
const items = async scope => JSON.parse((await read(`90_system/now-items/${scope}.json`)) ?? '{"items":[]}').items;
/** 項目への依頼を置く。項目がなければ見本の誤りなので止める。 */
async function mark(scope, text, fields, body) {
  // プロジェクト未定の行動にも印を付けられる版か。
  if (scope === LOOSE && !(features.item_record_scopes ?? []).includes(LOOSE)) { skipped.add(`${fields.operation}（${LOOSE}）`); return undefined; }
  const item = (await items(scope)).find(i => i.text === text && i.resolution === null);
  if (!item) throw new Error(`見本の項目がありません: ${scope} ${text}`);
  return put({ project_id: scope, item_key: item.key, confirmed: true, ...fields }, body);
}
const receipt = async id => JSON.parse(await read(`90_system/intake/${id}.json`)).result;

await mkdir(join(vaultPath, 'Input'), { recursive: true });
await cycle();

// プロジェクト・メモ・作業要約・行動・アイデア。
const HUB = 'project-01jabcdefghjkmnpqrstvwxyz1', SIDE = 'project-01jabcdefghjkmnpqrstvwxyz2', OLD = 'project-01jabcdefghjkmnpqrstvwxyz3';
await put({ operation: 'project-create', project_id: HUB, title: '集約ツール', aliases: ['ハブ'], keywords: ['集約'], confirmed: true }, '記録を1か所に集めたい');
await put({ operation: 'project-create', project_id: SIDE, title: '読書会', aliases: [], keywords: ['読書'], confirmed: true }, '月に1回集まる');
await put({ operation: 'project-create', project_id: OLD, title: 'まとめツール', aliases: [], keywords: ['まとめ'], confirmed: true }, '前に作ったもの');
await cycle();
for (const [project, text] of [[HUB, '名前の候補を出す'], [SIDE, '会場を予約する'], [OLD, '古い画面を消す']]) await put({ kind: 'action', project, occurred_at: at(-25) }, text);
await put({ operation: 'person-definition', person_id: 'person-01jabcdefghjkmnpqrstvwxyz0', action: 'add', name: '鈴木さん', aliases: ['鈴木'], confirmed: true });
await cycle();
const summary = (...next) => `## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n${next.map(n => `- [確認済み] ${n}`).join('\n')}\n## 未解決\n- 配布方法が決まっていない\n- 料金の決め方\n- 対象の年代\n- 問い合わせの受け方`;
const NEXT = ['利用者に見せる', '請求書を出す', '見積もりを取る', '配布先を探す', '説明を書く', '競合を調べる', '写真を選ぶ', '印刷所に聞く'];
await put({ kind: 'work-summary', source: 'mac-agent', tool: 'codex', project: HUB, occurred_at: at(-20) }, summary(...NEXT));
const memo = await put({ project: HUB, occurred_at: at(-15) }, '鈴木さんと話した。画面は1枚にまとめたい。\n2行目は細かい話。');
await put({ kind: 'work-summary', source: 'mac-agent', tool: 'codex', project: SIDE, occurred_at: at(-15) }, '## 次の一手\n- [提案] 次の本を選ぶ\n- [提案] 会費を集める');
const mixedText = '配布の話\n\n写真の話\n\n雑談', mixed = await put({ occurred_at: at(-14) }, mixedText);
await put({ occurred_at: at(-14) }, '開発を再開しやすくする仕組みがあると面白そう');
await put({ project: SIDE, happened_on: day(-10) }, '前回の会は5人だった', 'happened_on');
await put({ kind: 'action', project: HUB, occurred_at: at(-12) }, '動画を撮る');
await put({ kind: 'action', occurred_at: at(-11) }, '旅行の候補を調べる');
await put({ kind: 'action', occurred_at: at(-11) }, '靴を直す');
await cycle();
const memoId = (await receipt(memo)).inputId, mixedId = (await receipt(mixed)).inputId;

// 本人が未解決に足した問いと、本人が書いた現在地（書き直して、前に書いたものを経緯に残す）。
if (features.action_sections?.includes('open')) await put({ kind: 'action', project: HUB, meta: { action_section: 'open' }, occurred_at: at(-10) }, '配る相手をどうするか');
const written = await put({ operation: 'project-current', project_id: HUB, base: null, occurred_at: at(-9), confirmed: true }, '試作を3人に見せた');
await cycle();
if (written) await put({ operation: 'project-current', project_id: HUB, base: (await receipt(written)).currentId, occurred_at: at(-8), confirmed: true }, '感想を待っている');

// 項目の印（1つの項目に1種類ずつ。重ねて付く組も入れる）と、訂正・見直しなどの記録。
await mark(HUB, '請求書を出す', { operation: 'item-schedule', due: day(10), review_after: null, repeat: { unit: 'month', every: 1 } });
await mark(HUB, '利用者に見せる', { operation: 'item-schedule', due: day(-3), review_after: null });
await mark(HUB, '利用者に見せる', { operation: 'item-effort', effort: 'hour' });
await mark(HUB, '利用者に見せる', { operation: 'item-contexts', contexts: ['自宅', 'PC'] });
await mark(HUB, '利用者に見せる', { operation: 'item-references', references: [{ kind: 'input', input_id: memoId, title: '話したこと' }, { kind: 'url', url: 'https://example.com/guide' }] });
await mark(HUB, '利用者に見せる', { operation: 'item-progress', progress: { since: day(-5), note: '下書きまで' }, expected: null });
await mark(HUB, '見積もりを取る', { operation: 'item-wait', waiting: { who: '山田さん', since: day(-9) } });
await mark(HUB, '配布先を探す', { operation: 'item-someday', someday: { since: day(-9) } });
await mark(HUB, '説明を書く', { operation: 'item-steps', steps: { items: ['目次を作る', '下書きする'], done: 1 }, expected: null });
await mark(HUB, '競合を調べる', { operation: 'item-delegation', delegation: { since: day(-9), to: 'codex', note: '主要な3社' } });
await mark(HUB, '写真を選ぶ', { operation: 'item-promise', promise: { since: day(-9), person: 'person-01jabcdefghjkmnpqrstvwxyz0' } });
await mark(HUB, '印刷所に聞く', { operation: 'item-agenda', person: 'person-01jabcdefghjkmnpqrstvwxyz0' });
await mark(HUB, '料金の決め方', { operation: 'item-options', options: [{ label: '月ごと', pros: '始めやすい' }, { label: '買い切り' }] });
await mark(HUB, '対象の年代', { operation: 'item-options', options: [{ label: '大人' }, { label: '子ども' }] });
await mark(LOOSE, '旅行の候補を調べる', { operation: 'item-schedule', due: day(20), review_after: day(5) });
await mark(LOOSE, '旅行の候補を調べる', { operation: 'item-effort', effort: 'half-day' });
await mark(LOOSE, '靴を直す', { operation: 'item-delegation', delegation: { since: day(-9) } });
await put({ operation: 'correct', target_id: memoId }, '鈴木さんと話した。画面は2枚に分けたい。');
await put({ operation: 'weekly-review', on: day(-2), confirmed: true });
await put({ operation: 'day-close', action: 'close', on: day(-1), confirmed: true }, '請求書から始める');
await put({ operation: 'memo-split', action: 'split', input_id: mixedId, text_input_id: mixedId, text_hash: digest(mixedText), parts: [{ start: 0, end: 4, project: HUB }, { start: 6, end: 10 }], confirmed: true });
await put({ operation: 'period-note', period: day(-1).slice(0, 7), confirmed: true }, '人に話すと決まりやすかった');
await put({ operation: 'project-milestones', project_id: HUB, base: null, milestones: [{ title: 'β版を配る', target: day(30) }, { title: '正式版' }], confirmed: true });
await put({ operation: 'project-metrics', project_id: HUB, base: null, metrics: [{ name: '原稿', unit: '枚', direction: 'up', target: 300 }], confirmed: true });
await put({ operation: 'goals', base: null, goals: [{ title: '春までにβ版', done_when: '10人に使ってもらう', start: day(-20), end: day(100), project_ids: [HUB] }], confirmed: true });
await put({ operation: 'project-concerns', project_id: HUB, base: null, concerns: [{ text: '配布の審査が遅れる', weight: 'high' }], confirmed: true });
await cycle();
const blocked = (await items(HUB)).find(i => i.text === '見積もりを取る');
await mark(HUB, '説明を書く', { operation: 'item-blocks', after: [{ project_id: HUB, item_key: blocked.key }] });
const delegated = (await items(HUB)).find(i => i.text === '競合を調べる');
// 受領記録に残る、この版が付けた節目・数字のID（その依頼を知らない版にはない）。
const made = async (dir, pick) => { for (const name of await readdir(join(vaultPath, '90_system', dir)).catch(() => [])) { const id = pick(JSON.parse(await read(`90_system/${dir}/${name}`))); if (id) return id; } return undefined; };
const milestone = await made('project-milestones', r => r.milestones?.[0]?.id), metric = await made('project-metrics', r => r.metrics?.[0]?.id);
if (milestone) await mark(HUB, '印刷所に聞く', { operation: 'item-milestone', milestone });
if (metric) await put({ operation: 'metric-value', project_id: HUB, metric, on: day(0), value: 120, confirmed: true });
await mark(HUB, '請求書を出す', { operation: 'item-occurrence', action: 'done', due: day(10) });
if (features.operations.includes('capture') && (features.capture_fields ?? []).includes('about_item')) await put({ project: HUB, about_item: delegated.key }, '1社目は料金表が見つからない', 'about_item');
else skipped.add('capture.about_item');
if (delegated.delegation) await put({ operation: 'item-question', source: 'mac-agent', project_id: HUB, item_key: delegated.key, question: '価格は税込みで比べますか', choices: ['税込み', '税抜き'], tool: 'codex' });
await put({ operation: 'record-excerpt', action: 'add', input_id: memoId, confirmed: true }, '画面は2枚に分けたい');
await mark(HUB, '動画を撮る', { operation: 'item-resolution', action: 'resolve' });
const shoes = (await items(LOOSE)).find(i => i.text === '靴を直す');
if (shoes.delegation) await put({ operation: 'item-question', source: 'mac-agent', project_id: LOOSE, item_key: shoes.key, question: '色は黒ですか', tool: 'codex' });
if (features.operations.includes('item-options')) await mark(HUB, '対象の年代', { operation: 'item-resolution', action: 'resolve', chosen: '大人', decision_reason: '試してもらいやすい' });
if (features.item_decided) await mark(HUB, '問い合わせの受け方', { operation: 'item-resolution', action: 'resolve', decided: 'メールだけにする', decision_reason: '1人で返せる' });
else skipped.add('item-resolution.decided');
// AIの候補を1つ断る（提案の行は、項目一覧のproposalsで指す）。
if (features.candidate_declines) await put({ operation: 'candidate-decline', action: 'decline', candidates: [{ project_id: SIDE, item_key: JSON.parse(await read(`90_system/now-items/${SIDE}.json`)).proposals.find(p => p.text === '会費を集める').key }], confirmed: true });
else skipped.add('candidate-decline');
await mark(HUB, '名前の候補を出す', { operation: 'item-resolution', action: 'exclude', reason: 'outdated' });
await put({ kind: 'memo', project: HUB, continues: memoId }, 'その後、もう一度話した', 'continues');
await cycle();

// 選択肢から決めたものを、決めたことの一覧から外して入れ直す。
const decided = (await items(HUB)).find(i => i.text === '対象の年代')?.resolution;
if (decided) for (const action of ['exclude', 'include']) { await put({ operation: 'item-decision-mark', project_id: HUB, resolution_id: decided.id, action, confirmed: true }); await cycle(); }

// 定例の次の回も片付けてから、取り消して前の期日に戻す。
if (features.answer_undo) {
  const round = await mark(HUB, '請求書を出す', { operation: 'item-occurrence', action: 'done', due: (await items(HUB)).find(i => i.text === '請求書を出す').schedule.due });
  await cycle();
  await put({ operation: 'answer-undo', answer_id: (await receipt(round)).occurrenceId, confirmed: true });
  await cycle();
} else skipped.add('answer-undo');

// まだ読み取っていないメモに「読まなくてよい」の印を付ける（受け付けただけで、整理の前に印を付ける）。
if (features.operations.includes('organize-skip')) {
  const unread = await put({ project: HUB }, '読み取らなくてよい買い物の控え');
  await settle(); await core.ingest(config);
  await put({ operation: 'organize-skip', action: 'skip', input_id: (await receipt(unread)).inputId, confirmed: true });
  await cycle();
} else skipped.add('organize-skip');

// 1つの質問には答え、もう1つは答えを待ったままにする。
const asked = (await items(HUB)).find(i => i.text === '競合を調べる').question;
if (asked) await mark(HUB, '競合を調べる', { operation: 'item-answer', question_id: asked.ask_id, action: 'answer' }, '税込みで比べる');

// 作業要約が届き直して根拠が変わり、同じ文面の項目のキーが変わる（印は引き継がれる）。1つは消え、1つは増える。
await put({ kind: 'work-summary', source: 'mac-agent', tool: 'claude-code', project: HUB, occurred_at: at(-1) }, summary(...NEXT.filter(n => n !== '写真を選ぶ'), '感想を集める'));
await put({ operation: 'project-status', project_id: SIDE, project_hash: digest(await read(`10_projects/${SIDE}/project.md`)), status: 'paused', confirmed: true });
await put({ operation: 'project-merge', project_id: OLD, project_hash: digest(await read(`10_projects/${OLD}/project.md`)), into_id: HUB, into_hash: digest(await read(`10_projects/${HUB}/project.md`)), confirmed: true });
await cycle();
// 日付の変わる生成物を落ち着かせてから、受け付けていない依頼を残したまま更新する。
await cycle();
await mark(HUB, '感想を集める', { operation: 'item-effort', effort: 'quick' });
await mark(LOOSE, '靴を直す', { operation: 'item-schedule', due: day(3), review_after: null });
await put({ project: HUB }, '更新の前に書いて、まだ受け付けられていないメモ');
await put({ kind: 'action', project: HUB }, '更新の前に足した行動');
await settle();
// 項目一覧に出ない記録のうち、この版が対応していたものの名前。更新の後も、載っていた生成物に残ることを確かめる（compare.mjsのcompareNames）。
const NAMES = { 'project-milestones': 'β版を配る', 'metric-value': '原稿', goals: '春までにβ版', 'person-definition': '鈴木さん', correct: '画面は2枚に分けたい', 'item-options': '料金の決め方', 'project-current': '感想を待っている' };
const names = Object.entries(NAMES).filter(([operation]) => features.operations.includes(operation)).map(([, name]) => name);
process.stdout.write(JSON.stringify({ names, requests: count, pending: 4, skipped: [...skipped].sort(), operations: features.operations.length }) + '\n');
