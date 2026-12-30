#!/usr/bin/env node
// 本体とFlutterクライアントで二重に持つ規則（定例の次の回・期日の回・期日の区分・期日が重なる日・文字数の数え方など）を、
// 本体の関数が返した答えと一緒に書き出す（packages/core/test/fixtures/rule-cases.json）。
// アプリはこのファイル（固定参照の本体のもの）を読み、Dartの同じ役目の関数に同じ入力を渡して一致を確かめる（test/rule_cases_test.dart）。
// 本体の規則を変えたら、`npm run build && node scripts/export-rule-cases.mjs`で書き直す（packages/core/test/rule-cases.test.tsが古いままのファイルを見つける）。
// 日付とタイムゾーンは入力に固定する（実行した日に左右されない）。
import { writeFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

export const RULE_CASES_PATH = fileURLToPath(new URL('../packages/core/test/fixtures/rule-cases.json', import.meta.url));

const addDays = (date, days) => { const [y, m, d] = date.split('-').map(Number); return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10); };
const repeatJson = r => r === null ? null : { unit: r.unit, every: r.every, ...(r.day !== undefined ? { day: r.day } : {}), ...(r.weekdays ? { weekdays: r.weekdays } : {}) };

/** 規則の名前と説明。アプリの対応表に名前がない規則は「アプリにない規則」として一覧に出す（失敗にはしない）。 */
const RULES = {
  'advance-due': '定例の期日を1回分進める（advanceDue）。毎月は覚えた日（day）を短い月で月末に丸める。曜日の指定は期日より後の最初の指定した曜日',
  'next-occurrence-due': '今回を片付けたときの次の期日（nextOccurrenceDue）。今日より後になるまで進める',
  'due-rounds': '[today, end]に来る期日の回（dueRounds）。roundは今の回より後の回',
  'every-day-repeat': '毎日・平日のようにほぼ毎日来る定例か（everyDayRepeat）',
  'short-repeat': '間隔が7日以内の繰り返しか（shortRepeat）',
  'repeat-label': '繰り返しの表示（repeatLabel）',
  'schedule-bucket': '期日の区分と、見直す日まで隠すか（scheduleBucket）',
  'awaiting-round': '次の回を待っている定例か（awaitingRound）',
  'due-placement': '期日の欄での置き場（duePlacement）。必ずの期限切れ・今日は先頭、目安の期限切れは1行にまとめる',
  'hours-label': '時間の表示（hoursLabel）',
  'day-load-label': '1日の件数と手間の表示（dayLoadLabel）',
  'due-load': '期日が重なる日（dueLoad）。件数・手間・必ずの件数・重なるか（件数のある日だけ）と、毎日・平日の定例の数',
  'concern-text': '懸念の文（60文字・1行・前後の空白なし）として受け付けるか。文字数はコードポイントで数える（zod 4の上限と同じ。絵文字1つは1文字）',
  'goal-title': '目標の名前（40文字・1行・前後の空白なし）として受け付けるか。文字数はコードポイントで数える（zod 4の上限と同じ。絵文字1つは1文字）',
  'goal-phase': '目標の期間の状態（goalPhase）と終了日までの日数（goalDaysLeft）',
  'memo-research-match': 'メモがAIに調べものを頼む言い方を含むか（memoResearchMatch）。最初の頼みの位置（UTF-16）と長さ。含まなければnull',
  'memo-research-points-only': '頼みの段落が、ほかの段落を指すだけの頼みか（memoResearchPointsOnly）。trueなら言い方で見分けたメモは依頼にしない',
  'memo-research-subject': '依頼の文に、頼みの言い方・指示語・つなぎの語を除いて調べる中身が残るか（memoResearchHasSubject）',
  'memo-research-question': 'メモから作る依頼の文（memoResearchQuestion）。頼みを書いた段落（500文字まで）。段落が長ければ頼みまでの500文字（頼みの後は60文字まで）。ほかの段落は足さない',
  'today-in': '設定のタイムゾーン（Asia/Tokyo）での今日（todayIn）',
  'not-doing-lines': 'project.mdのやらないこと（not_doing）の読み方（notDoingLines）。文字列は改行で分け、文字列の一覧はそのまま。制御文字を空白にし、前後の空白・行頭の箇条書きの印・空の行・NFKCと小文字で同じ行を除く',
  'not-doing-normalize': '送るやらないことの正規化（normalizeNotDoing）。5件・1件100文字（コードポイント）を超えればnull（断る）',
  'not-doing-line': '「やらないと決めたこと」として外すときに添える行（notDoingLineSchema）として受け付けるか',
  'add-months-clamped': '答え合わせの日の候補（addMonthsClamped）。日付にNか月を足し、その月にない日は月末に丸める',
  'elapsed-label': '解決してからの長さの表示（elapsedLabel）。暦の月の差（日が届かなければ1つ少なく）で、1か月に満たなければ日数',
  'record-link-parse': 'メモの [[ ]] リンクの拾い方（parseLinks）。表示名・見出し付きを含み、埋め込み・コードブロック・インラインコード・URL・空の先は拾わない',
  'record-link-key': '[[ ]] の名前を比べる形（linkKey）。NFKC・小文字・前後の空白を除き、続く空白を1つに',
  'record-link-id': '[[ ]] の先がIDの形か（linkIdOf）。IN-…・日付_IN-…・IDEA-…（末尾の .md と前のフォルダーは除く）',
  'decision-check-date': '答え合わせの日として受け付けるか（decisionCheckDateAllowed）。明日から731日以内',
  'decided-text': '選択肢を使わずに書く決めたこと（decidedTextSchema。100文字・1行・前後の空白なし）として受け付けるか。文字数はコードポイントで数える（zod 4の上限と同じ。絵文字1つは1文字）',
  'decided-label': '解決の記録に残した決めたこと（item-resolutionsのdecided）を、経緯に示す文（decisionLabel）',
  'project-resume-date': '休止したプロジェクトの再開を考える日として受け付けるか（projectResumeDateAllowed）。決めた日の翌日から731日以内',
  'someday-stale': '「いつかやる」の行を見直していないと数えるか（somedayStale）。見直してから30日以上か、見直した記録がない行。再開を考える日を決めたプロジェクトは数えない',
  'progress-stale': '取りかかり中が止まっているか（progressStale・progressTouched）。印の更新・作業したAIの名指し・項目についてのメモの最後の日から14日以上',
  'delegation-stale': 'AIに任せた項目の最後に動いた日（delegationMoved）と、止まっているか（delegationStale）。任せた日・作業したAIの名指し・質問した日・答えた日の最後の日から14日以上。答えを待っている間は止まっていると数えない',
  'memo-blocks': 'メモを話ごとに分けるときのまとまり（memoBlocks）。空行・見出し・いちばん外側の箇条書きで切り、コードブロックの中では切らない。位置はUTF-16の文字数。joinedは前のまとまりとの間に空行がないもの',
  'project-current-lines': '本人が書いた現在地の行の分け方（parseProjectCurrent）。行頭の箇条書きの印・前後の空白・空の行を除く。3行・1行100文字（コードポイント）を超える・使えない文字があればnull（断る）。空の一覧は下げる',
  'project-current-stale': '本人が書いた現在地の書き直しを促すか（projectCurrentStale）。書いた後に記録があり、書いた日から14日以上',
  'question-answer': 'AIからの質問への答えの整え方（parseQuestionAnswer）。改行をそろえ、前後の空行と行末の空白を除く。空・500文字（コードポイント）超・20行超・改行以外の制御文字はnull（断る）',
};

/** 本体のビルド（@context-hub/core）から、規則ごとの {rule, name, input, expected} を作る。 */
export function buildRuleCases(core) {
  const cases = [], add = (rule, name, input, expected) => { if (!RULES[rule]) throw new Error(`規則の説明がありません: ${rule}`); cases.push({ rule, name, input, expected }); };
  const repeats = {
    daily: { unit: 'day', every: 1 }, every3d: { unit: 'day', every: 3 }, every8d: { unit: 'day', every: 8 }, weekly: { unit: 'week', every: 1 }, biweekly: { unit: 'week', every: 2 },
    workdays: { unit: 'week', every: 1, weekdays: [1, 2, 3, 4, 5] }, mwf: { unit: 'week', every: 1, weekdays: [1, 3, 5] }, weekend: { unit: 'week', every: 1, weekdays: [6, 7] },
    sixDays: { unit: 'week', every: 1, weekdays: [1, 2, 3, 4, 5, 6] }, everyWeekday: { unit: 'week', every: 1, weekdays: [1, 2, 3, 4, 5, 6, 7] },
    monthly31: { unit: 'month', every: 1, day: 31 }, monthly30: { unit: 'month', every: 1, day: 30 }, monthly29: { unit: 'month', every: 1, day: 29 }, quarterly31: { unit: 'month', every: 3, day: 31 }, yearly: { unit: 'month', every: 12, day: 29 },
  };
  // 定例の次の回: 月末・閏年の境目は、2027〜2028年の各月の28〜31日を自動で並べる。
  for (const [label, repeat] of Object.entries(repeats)) {
    const starts = repeat.unit === 'month' ? [] : ['2026-12-28', '2026-12-31', '2027-02-26', '2028-02-28'];
    for (const due of starts) add('advance-due', `${label}-${due}`, { due, repeat: repeatJson(repeat) }, core.advanceDue(due, repeat));
  }
  for (const year of [2027, 2028]) for (let month = 1; month <= 12; month++) for (const d of [28, 29, 30, 31]) {
    const due = `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
    if (new Date(`${due}T00:00:00Z`).getUTCMonth() !== month - 1) continue;
    for (const label of ['monthly31', 'monthly29', 'quarterly31', 'yearly']) add('advance-due', `${label}-${due}`, { due, repeat: repeatJson(repeats[label]) }, core.advanceDue(due, repeats[label]));
  }
  // 曜日の指定は、14日続けて各曜日から進める。
  for (let i = 0; i < 14; i++) {
    const due = addDays('2026-12-14', i);
    for (const label of ['workdays', 'mwf', 'weekend', 'sixDays']) add('advance-due', `${label}-${due}`, { due, repeat: repeatJson(repeats[label]) }, core.advanceDue(due, repeats[label]));
  }
  for (const [label, due, today] of [['weekly', '2026-12-01', '2026-12-17'], ['weekly', '2026-12-17', '2026-12-17'], ['daily', '2026-11-30', '2026-12-17'], ['monthly31', '2026-08-31', '2026-12-17'], ['workdays', '2026-12-11', '2026-12-19'], ['quarterly31', '2026-01-31', '2026-12-17']])
    add('next-occurrence-due', `${label}-${due}-${today}`, { due, repeat: repeatJson(repeats[label]), today }, core.nextOccurrenceDue(due, repeats[label], today));
  for (const [name, due, repeat, today, end] of [
    ['none-in', '2026-12-20', null, '2026-12-17', '2026-12-30'], ['none-past', '2026-12-16', null, '2026-12-17', '2026-12-30'], ['none-after', '2026-12-31', null, '2026-12-17', '2026-12-30'],
    ['weekly-future', '2026-12-18', repeats.weekly, '2026-12-17', '2026-12-30'], ['weekly-overdue', '2026-12-10', repeats.weekly, '2026-12-17', '2026-12-30'],
    ['every3d-today', '2026-12-17', repeats.every3d, '2026-12-17', '2026-12-30'], ['mwf-overdue', '2026-12-14', repeats.mwf, '2026-12-17', '2026-12-30'],
    ['monthly31-over-feb', '2027-01-31', repeats.monthly31, '2027-01-20', '2027-03-31'], ['biweekly', '2026-12-17', repeats.biweekly, '2026-12-17', '2027-01-31'],
  ]) add('due-rounds', name, { due, repeat: repeatJson(repeat), today, end }, core.dueRounds(due, repeat, today, end));
  for (const [label, repeat] of [['none', null], ...Object.entries(repeats)]) {
    add('every-day-repeat', label, { repeat: repeatJson(repeat) }, core.everyDayRepeat(repeat));
    if (repeat) {
      add('short-repeat', label, { repeat: repeatJson(repeat) }, core.shortRepeat(repeat));
      add('repeat-label', label, { repeat: repeatJson(repeat) }, core.repeatLabel(repeat));
    }
  }
  for (const [label, repeat] of [['every2m', { unit: 'month', every: 2, day: 5 }], ['every10d', { unit: 'day', every: 10 }], ['tuethu', { unit: 'week', every: 1, weekdays: [2, 4] }]]) add('repeat-label', label, { repeat: repeatJson(repeat) }, core.repeatLabel(repeat));
  const today = '2026-12-17';
  for (const [name, due, review] of [['none', null, null], ['overdue', '2026-12-16', null], ['today', today, null], ['week-end', '2026-12-23', null], ['later', '2026-12-24', null], ['review-future', null, '2026-12-18'], ['review-today', null, today], ['near-due-review-future', '2026-12-19', '2026-12-30'], ['far-due-review-future', '2027-01-10', '2026-12-30'], ['far-due-review-past', '2027-01-10', '2026-12-01']])
    add('schedule-bucket', name, { due, review_after: review, today }, core.scheduleBucket({ due, review_after: review }, today));
  for (const [name, due, repeat] of [['no-repeat', '2026-12-18', null], ['weekly-future', '2026-12-18', repeats.weekly], ['weekly-today', today, repeats.weekly], ['every8d-future', '2026-12-18', repeats.every8d], ['monthly-future', '2026-12-18', repeats.monthly31], ['workdays-future', '2026-12-18', repeats.workdays], ['biweekly-future', '2026-12-18', repeats.biweekly]])
    add('awaiting-round', name, { due, repeat: repeatJson(repeat), today }, core.awaitingRound({ due, repeat }, today));
  for (const bucket of ['overdue', 'today', 'week']) for (const firmness of ['firm', 'soft', null]) add('due-placement', `${bucket}-${firmness ?? 'none'}`, { bucket, firmness }, core.duePlacement(bucket, firmness));
  for (const hours of [0.25, 0.5, 0.75, 1, 1.25, 1.5, 4, 4.25, 5.25, 12]) add('hours-label', String(hours), { hours }, core.hoursLabel(hours));
  for (const [name, day] of [['empty-effort', { count: 3, hours: 0, unestimated: 3, firm: 0 }], ['mixed', { count: 6, hours: 5, unestimated: 2, firm: 0 }], ['all-estimated', { count: 2, hours: 1.25, unestimated: 0, firm: 0 }], ['firm', { count: 4, hours: 4.25, unestimated: 1, firm: 2 }], ['firm-only', { count: 2, hours: 0, unestimated: 2, firm: 2 }]])
    add('day-load-label', name, day, core.dayLoadLabel(day));
  const settings = { days: 14, max_items: 2, max_hours: 4, effort_hours: { quick: 0.25, hour: 1, 'half-day': 4 }, firm_crowded: core.FIRM_CROWDED };
  const load = (name, entries) => {
    const result = core.dueLoad(entries.map(e => ({ section: 'next', text: e.key, ...e, repeat: e.repeat ?? null })), today, { days: settings.days, maxItems: settings.max_items, maxHours: settings.max_hours });
    add('due-load', name, { today, settings, entries: entries.map(e => ({ scope: e.scope, key: e.key, due: e.due, repeat: repeatJson(e.repeat ?? null), ...(e.effort ? { effort: e.effort } : {}), ...(e.firm ? { firm: true } : {}) })) },
      { days: result.days.filter(d => d.count > 0).map(d => ({ date: d.date, count: d.count, hours: d.hours, unestimated: d.unestimated, firm: d.firm, crowded: d.crowded, items: d.items.map(x => `${x.scope}/${x.key}${x.round ? '+' : ''}`) })), every_day: result.everyDay.length });
  };
  load('count-over', [{ scope: 'hub', key: 'a', due: '2026-12-20' }, { scope: 'hub', key: 'b', due: '2026-12-20' }, { scope: '_unassigned', key: 'c', due: '2026-12-20' }, { scope: 'docs', key: 'd', due: '2026-12-21' }]);
  load('hours-over', [{ scope: 'hub', key: 'a', due: '2026-12-20', effort: 'half-day' }, { scope: 'hub', key: 'b', due: '2026-12-20', effort: 'quick' }, { scope: 'hub', key: 'c', due: '2026-12-22', effort: 'half-day' }]);
  load('firm-two', [{ scope: 'hub', key: 'a', due: '2026-12-20', firm: true }, { scope: 'docs', key: 'b', due: '2026-12-20', firm: true }, { scope: 'hub', key: 'c', due: '2026-12-21', firm: true }]);
  load('repeats', [{ scope: 'hub', key: 'daily', due: '2026-12-10', repeat: repeats.daily }, { scope: 'hub', key: 'weekly', due: '2026-12-10', repeat: repeats.weekly }, { scope: 'hub', key: 'mwf', due: '2026-12-18', repeat: repeats.mwf }, { scope: 'hub', key: 'once', due: '2026-12-16' }, { scope: 'hub', key: 'workdays', due: '2026-12-18', repeat: repeats.workdays }]);
  const texts = [['ascii', 'Deadline slips'], ['japanese', '締切に間に合わない'], ['empty', ''], ['leading-space', ' 締切'], ['trailing-space', '締切 '], ['full-width-space', '締切\u3000'], ['newline', '締切\n遅れる'], ['tab', '締切\t遅れる'], ['bidi', '締切\u202e遅れる'], ['line-separator', '締切\u2028遅れる'],
    ['emoji-20', '🎯'.repeat(20)], ['emoji-21', `${'🎯'.repeat(20)}a`], ['emoji-40', '🎯'.repeat(40)], ['emoji-41', '🎯'.repeat(41)], ['kana-40', 'あ'.repeat(40)], ['kana-41', 'あ'.repeat(41)], ['kana-60', 'い'.repeat(60)], ['kana-61', 'い'.repeat(61)], ['emoji-30', '😀'.repeat(30)], ['emoji-31', `${'😀'.repeat(30)}x`], ['emoji-60', '😀'.repeat(60)], ['emoji-61', '😀'.repeat(61)], ['combining', 'が'.normalize('NFD').repeat(20)]];
  for (const [name, text] of texts) {
    add('concern-text', name, { text }, core.concernTextSchema.safeParse(text).success);
    add('goal-title', name, { text }, core.goalTitleSchema.safeParse(text).success);
  }
  const goal = { start: '2026-12-01', end: '2027-02-28' };
  for (const day of ['2026-11-30', '2026-12-01', '2027-01-15', '2027-02-28', '2027-03-01', '2027-04-10'])
    add('goal-phase', day, { ...goal, today: day }, { phase: core.goalPhase(goal, day), days_left: core.goalDaysLeft(goal, day) });
  const notDoing = [['plain', ['iOS版は作らない', '有料プランは扱わない']], ['bullets', ['- iOS版は作らない', '* 英語版', '+ 有料', '・ 紙の資料', '-- 二重']], ['blank-and-dup', ['', '  ', 'ＡＢＣ', 'abc', 'Abc ']], ['controls', ['iOS\t版\u0007は作らない', '行\u2028区切り']],
    ['string', 'iOS版は作らない\r\n- 英語版\n\n有料プラン'], ['non-string', [1, 'ok', null]], ['six', ['a1', 'a2', 'a3', 'a4', 'a5', 'a6']], ['emoji-100', ['🎯'.repeat(100)]], ['emoji-101', ['🎯'.repeat(101)]], ['kana-101', ['あ'.repeat(101)]], ['empty', []]];
  for (const [name, value] of notDoing) {
    add('not-doing-lines', name, { value }, core.notDoingLines(value));
    if (Array.isArray(value) && value.every(v => typeof v === 'string')) { let out = null; try { out = core.normalizeNotDoing(value); } catch { /* 上限を超える */ } add('not-doing-normalize', name, { value }, out); }
  }
  for (const [name, text] of [['ok', 'iOS版は作らない — 端末を持っていない'], ['empty', ''], ['leading-space', ' iOS'], ['tab', 'iOS\t版'], ['newline', 'iOS\n版'], ['emoji-100', '🎯'.repeat(100)], ['emoji-101', '🎯'.repeat(101)], ['full-width-space', 'iOS\u3000']])
    add('not-doing-line', name, { text }, core.notDoingLineSchema.safeParse(text).success);
  for (const [date, months] of [['2026-01-31', 1], ['2028-01-31', 1], ['2026-11-30', 3], ['2026-12-21', 1], ['2026-12-21', 3], ['2026-08-31', 6], ['2027-12-15', 1], ['2026-03-31', 11], ['2026-05-31', 12]])
    add('add-months-clamped', `${date}+${months}`, { date, months }, core.addMonthsClamped(date, months));
  for (const [from, to] of [['2026-09-21', '2026-12-21'], ['2026-09-21', '2026-12-20'], ['2026-01-31', '2026-02-28'], ['2026-01-31', '2026-02-27'], ['2026-12-01', '2026-12-21'], ['2026-12-21', '2026-12-21'], ['2026-12-21', '2026-12-20'], ['2026-12-21', '2027-12-21'], ['2026-11-30', '2027-02-28'], ['2028-02-29', '2029-02-28']])
    add('elapsed-label', `${from}..${to}`, { from, to }, core.elapsedLabel(from, to));
  for (const date of ['2026-12-21', '2026-12-22', '2028-12-21', '2028-12-22', '2026-12-20', '2026-02-30'])
    add('decision-check-date', date, { date, today: '2026-12-21' }, core.decisionCheckDateAllowed(date, '2026-12-21'));
  for (const [name, text] of [['plain', '知り合いにだけ渡す'], ['empty', ''], ['spaces', '  '], ['lead', ' 直接渡す'], ['trail', '直接渡す\u3000'], ['newline', '一\n二'], ['tab', '一\t二'], ['separator', '区切り\u2028です'], ['max', 'あ'.repeat(100)], ['over', 'あ'.repeat(101)], ['emoji', '🎯'.repeat(100)], ['emoji-over', '🎯'.repeat(101)]])
    add('decided-text', name, { text }, core.decidedTextSchema.safeParse(text).success);
  for (const [name, decided] of [['text', { text: '知り合いにだけ渡す' }], ['reason', { text: '知り合いにだけ渡す', reason: '感想を先に聞きたい' }], ['passed', { text: '来年まで待つ', passed: ['ストアで配る', '直接渡す'] }], ['both', { text: '来年まで待つ', reason: '手が足りない', passed: ['ストアで配る'] }]])
    add('decided-label', name, { decided }, core.decisionLabel(core.decisionsByResolution([], [{ id: 'RES-01JABCDEFGHJKMNPQRSTVWXYZ0', decided }]).get('RES-01JABCDEFGHJKMNPQRSTVWXYZ0')));
  for (const date of ['2026-12-22', '2026-12-23', '2028-12-22', '2028-12-23', '2026-12-21', '2027-02-29'])
    add('project-resume-date', date, { date, decided_on: '2026-12-22' }, core.projectResumeDateAllowed(date, '2026-12-22'));
  for (const [name, reviewed, resume_on] of [['29-days', '2026-11-23', null], ['30-days', '2026-11-22', null], ['never', null, null], ['resume-later', '2026-01-01', '2027-03-01'], ['resume-due', '2026-01-01', '2026-12-22'], ['never-with-resume', null, '2027-03-01']])
    add('someday-stale', name, { reviewed, resume_on, today: '2026-12-22' }, core.somedayStale({ reviewed, ...(resume_on ? { resume_on } : {}) }, '2026-12-22'));
  for (const [name, updated, worked, note] of [['13-days', '2026-12-09', null, null], ['14-days', '2026-12-08', null, null], ['worked', '2026-11-01', '2026-12-10', null], ['note', '2026-11-01', null, '2026-12-10'], ['worked-and-note', '2026-11-01', '2026-11-20', '2026-12-09'], ['old-note', '2026-11-20', null, '2026-11-01'], ['older-note', '2026-12-10', null, '2026-11-01']])
    add('progress-stale', name, { updated, worked, note, today: '2026-12-22' }, core.progressStale({ updated, worked: core.progressTouched({ ...(worked ? { worked: { on: worked } } : {}), ...(note ? { notes: { on: note } } : {}) }) }, '2026-12-22'));
  for (const [name, since, worked, question] of [
    ['13-days', '2026-12-09', null, null], ['14-days', '2026-12-08', null, null], ['worked', '2026-11-01', '2026-12-10', null], ['worked-before', '2026-12-10', '2026-11-01', null],
    ['open', '2026-11-01', null, { state: 'open', asked_on: '2026-11-05' }], ['answered', '2026-11-01', null, { state: 'answered', asked_on: '2026-11-05', answered_on: '2026-12-10' }],
    ['answered-old', '2026-11-01', '2026-11-07', { state: 'answered', asked_on: '2026-11-05', answered_on: '2026-11-06' }], ['dismissed-old', '2026-11-01', null, { state: 'dismissed', asked_on: '2026-11-05', answered_on: '2026-11-06' }]]) {
    const activity = { ...(worked ? { worked } : {}), ...(question ? { question } : {}) };
    add('delegation-stale', name, { since, worked, question, today: '2026-12-22' }, { moved: core.delegationMoved({ since }, activity), stale: core.delegationStale({ since }, activity, '2026-12-22') });
  }
  for (const [name, text] of [['plain', '税込みで'], ['trim', '\r\n\n 税込みで  \r\n送料は別\t\n\n'], ['empty', ' \n　\n'], ['max', 'あ'.repeat(500)], ['over', 'あ'.repeat(501)], ['emoji', '🎯'.repeat(500)], ['lines-20', Array(20).fill('a').join('\n')], ['lines-21', Array(21).fill('a').join('\n')], ['control', 'ベル\u0007'], ['separator', '区切り\u2028です'], ['tab-inside', 'a\tb']]) {
    let out = null; try { out = core.parseQuestionAnswer(text); } catch { /* 受け付けない */ }
    add('question-answer', name, { text }, out);
  }
  const currentTexts = [['one', '原稿は半分まで'], ['three', '一\n二\r\n三'], ['four', '一\n二\n三\n四'], ['blank-lines', '\n一\n\n  二  \n'], ['bullets', '- 一\n* 二\n・ 三'], ['nested-bullet', '- - 一'], ['hyphen-word', '-3度まで下がった'], ['only-bullet', '- '], ['empty', ' \n　\n'],
    ['tab', '一\t二'], ['max', 'あ'.repeat(100)], ['over', 'あ'.repeat(101)], ['emoji', '🎯'.repeat(100)], ['emoji-over', '🎯'.repeat(101)], ['control', 'ベル\u0007'], ['separator', '区切り\u2028です'], ['bidi', '向き\u202eです']];
  for (const [name, text] of currentTexts) {
    let out = null; try { out = core.parseProjectCurrent(text); } catch { /* 受け付けない */ }
    add('project-current-lines', name, { text }, out);
  }
  for (const [name, writtenOn, day, since] of [['13-days', '2026-12-14', '2026-12-27', 3], ['14-days', '2026-12-13', '2026-12-27', 1], ['no-records', '2026-11-01', '2026-12-27', 0], ['over-year', '2026-12-31', '2027-01-14', 2], ['future', '2026-12-28', '2026-12-27', 1]])
    add('project-current-stale', name, { written_on: writtenOn, today: day, records_since: since }, core.projectCurrentStale(writtenOn, day, since));
  const linkTexts = [['plain', '[[集約ツール]]'], ['alias', '[[集約ツール|ツール]]'], ['heading', '[[佐藤さん#話したこと]]'], ['both', '[[ 集約ツール #節 | 別名 ]]'], ['embed', '![[画像.png]] [[残る]]'],
    ['inline-code', '`[[コード]]` [[外]]'], ['fence', '```\n[[中]]\n```\n[[外]]'], ['tilde-fence', '~~~md\n[[中]]\n~~~'], ['empty', '[[  ]] [[|表示]]'], ['newline', '[[a\nb]]'], ['nested', '[[[[入れ子]]]]'],
    ['dup', '[[A]] [[A]] [[A|別]]'], ['url', 'https://example.com/[[x]] [[y]]'], ['crlf', '[[一]]\r\n[[二]]'], ['long', `[[${'あ'.repeat(201)}]] [[${'い'.repeat(200)}]]`], ['emoji', '[[🎯目標]]'], ['hash-only', '[[#見出しだけ]]']];
  for (const [name, text] of linkTexts) add('record-link-parse', name, { text }, core.parseLinks(text));
  for (const [name, text] of [['ascii', 'Context Hub'], ['full-width', '  ＡＢＣ　ツール '], ['tabs', 'a\t\tb'], ['turkish', 'İstanbul'], ['sigma', 'ΣΟΦΟΣ ς'], ['kana', 'ｶﾀｶﾅ'], ['empty', '   ']])
    add('record-link-key', name, { text }, core.linkKey(text));
  for (const [name, text] of [['input', 'IN-01JABCDEFGHJKMNPQRSTVWXYZ9'], ['file', '2026-10-30_IN-01JABCDEFGHJKMNPQRSTVWXYZ9.md'], ['path', '00_inbox/2026-10-30_IN-01JABCDEFGHJKMNPQRSTVWXYZ9'], ['idea', '20_ideas/IDEA-01JABCDEFGHJKMNPQRSTVWXYZ9.md'], ['short', 'IN-123'], ['lower', 'in-01jabcdefghjkmnpqrstvwxyz9'], ['name', '集約ツール']])
    add('record-link-id', name, { text }, core.linkIdOf(text) ?? null);
  for (const [name, text] of [['paragraphs', '一つめの話\n続き\n\n二つめの話'], ['bullets', '予定\n- 見積もり\n  - 山田さん\n  続き\n- 写真\n\n雑談'], ['numbers', '1. 一\n2) 二\n３．全角の数字\n3．全角の点\n1.5倍'], ['dots', '・全角の点\r\n・もう1つ\r\n\r\n'], ['headings', '# 見出し\n本文\n## 次\n本文'], ['fence', '前\n```\n- 中\n\n中\n```\n後\n\n次'], ['indent', '  - 字下げ\n- 浅い\n\t- タブ'], ['wide-indent', '・親\n　・子\n・次'], ['minus', '-5度\n- 箇条'], ['emoji', '🎯目標\n\n👩‍👩‍👧の話 '], ['blank', ' \n　\n'], ['empty', '']])
    add('memo-blocks', name, { text }, core.memoBlocks(text));
  const researchTexts = [['want', 'UPSの選び方を調べて欲しい'], ['hiragana', '電気代の比較をしらべてほしい'], ['please', 'ageとgpgの違いを調べてください'], ['leave', '明日までに調べておいて'], ['casual', 'NASの候補、調べといて'],
    ['end', 'ウィジェットテストの書き方を調べて'], ['end-question', 'これ調べて？'], ['head', '調べて: 小さなUPSの選び方'], ['head-newline', '調べて\nUPSの選び方'], ['research', 'OpenClawの更新をリサーチしてほしい'], ['survey', '期限の調査をお願い'],
    ['plan', 'UPSの選び方を調べる'], ['want-self', 'あとで調べたい'], ['tried', '調べてみたけれど分からない'], ['then', '調べてから決める'], ['connective', 'ネットで調べて、注文した'], ['reported', '田中さんに調べてほしいと言われた'],
    ['reported-tte', '調べておいてって頼まれた'], ['to-other', '妻にUPSの選び方を調べてほしい'], ['to-other-san', '田中さんにUPSの選び方を調べてもらいたい'], ['speaker', '田中さん: UPSの選び方を調べてください'], ['quote-line', 'メールの返事。\n> 見積もりの相場を調べて欲しい'], ['to-ai', 'Claudeさんに UPSの選び方を調べてほしい'], ['from-other', '妻に勧められたUPSを調べて欲しい'], ['other-then-own', '田中さんに返事するので、UPSを調べて欲しい'], ['label', 'メモ: UPSの選び方を調べてください'], ['modifier', '家族に合う保険を調べて欲しい'], ['modifier-before', '業者に頼む前に雨漏りの直し方を調べて欲しい'], ['to-ai-inside', 'UPSの選び方をClaudeさんに調べてほしい'], ['vocative', '部長、UPSの選び方を調べてください'], ['mention', '@tanaka UPSの選び方を調べてください'], ['salutation', '田中さんへ\nUPSの選び方を調べてください'], ['to-other-adjective', '妻に安いUPSを調べてほしい'], ['modifier-yasui', '母に使いやすいスマホを調べて欲しい'], ['modifier-yasashii', '子供に優しい家電を調べて欲しい'], ['to-other-madeni', '田中さんに来週までにUPSを調べてほしい'], ['speaker-previous-line', '田中さん: こんにちは\nUPSの選び方を調べてください'], ['speaker-blank-line', '田中さん: こんにちは\n \nUPSの選び方を調べてください'], ['speaker-ai-previous', 'Claude: こんにちは\nUPSの選び方を調べてください'], ['speaker-self-line', '田中さん: UPSどう？\n自分: UPSの選び方を調べてください'], ['reported-then-own', '調べてほしいと言われた件。UPSの選び方を調べて欲しい'], ['noun', '調べものが多い'], ['empty', ''], ['emoji', '🎯の意味を調べて欲しい'],
    ['done-kureta', '田中さんが調べてくれた'], ['done-kudasatta', '先生が調べてくださった'], ['done-yokatta', '調べておいてよかった'], ['nobody', '誰も調べてくれない'], ['reported-kudasai', '「調べてください」と言われた'],
    ['reported-oite', '調べておいてほしいって言われた'], ['asked-other', '業者に雨漏りの調査をお願いした'], ['asked-polite', '期限の調査をお願いします'], ['mune', '部長に調べてほしい旨を伝えた'], ['head-comma', '調べて、注文した'],
    ['bullet-tail', 'やること\n- 保険のこと調べて\n- 牛乳'], ['wrapped', '先方で調べて\nくれるとのこと'], ['matome', '競合の価格を調べてまとめてほしい'], ['oshiete', 'UPSの価格を調べて教えて'], ['houkoku', 'UPSの価格を調べて報告して。'],
    ['mitehoshii', '静音化の方法を調べてみてほしい'], ['moratte-ii', 'UPSを調べてもらってもいい？'], ['itadaki', 'UPSを調べていただきたいです'], ['kureru', 'UPSの選び方、調べてくれる？'], ['tail-line', 'やること\nUPSの選び方を調べて'],
    ['ne', 'UPSを調べてね'], ['tasukaru', 'UPSを調べてもらえると助かる'], ['toite-kureru', 'UPS、調べといてくれる？'], ['comma-after', 'UPSを調べて、まとめてほしい'], ['o-shirabe', 'UPSをお調べください'], ['bracket-head', '【調べて】UPSの選び方'], ['hash-head', '#調べて UPSの選び方'],
    ['about-feature', '「調べて欲しい」と書くとAIが調べてくれる'], ['kakeba', '調べて欲しいと書けばAIが調べる機能'], ['quote', '佐藤さんから「次回までに予算を調べてきてください」'], ['comma-mail', '調べてください、とお客様にメールした'],
    ['kudasaimashita', '田中さんが丁寧に調べてくださいました'], ['shiyouka', '調査をお願いしようか迷う'], ['kureruka-fuan', '調べてくれないか不安'], ['self-note', 'Rustのライフタイム、あとで調べて'], ['wake', '調べてほしいわけではない'],
    ['naraba', '調べて欲しいなら自分で調べろと言われた'], ['kadouka', '調べてもらえるかどうか分からない'], ['omotteita', '調べてほしいと思っていたことが解決した'], ['omotteimasu', 'UPSを調べて欲しいと思っています'], ['koto-ga-aru', 'UPSについて調べてほしいことがある']];
  for (const [name, text] of researchTexts) add('memo-research-match', name, { text }, core.memoResearchMatch(text) ?? null);
  for (const [name, text] of [['subject', 'UPSの選び方を調べて欲しい'], ['no-subject', 'これ調べといて'], ['no-subject-polite', 'あれ調べて欲しいです。'], ['subject-short', '車について調べて'], ['addressed', 'Claudeさん、これ調べてほしい'], ['detail-only', 'これについて詳しく調べてほしい']])
    add('memo-research-subject', name, { text }, core.memoResearchHasSubject(text));
  for (const [name, text] of [['short', '  短いメモ。調べて欲しい  '], ['two-paragraphs', '通院の記録。\n\nUPSの選び方を調べて欲しい'], ['pointer', 'https://example.com/a\n記事を読んだ。\n\nこれについてUPSの観点で調べてほしい'], ['not-pointer-areba', '今日は通院した。\n\n電気代の比較で安いものがあれば調べて欲しい'], ['not-pointer-sorezore', '家族の予定。\n\n保険の種類をそれぞれ調べて欲しい'], ['pointer-kono', '記事 https://example.com/a\n\nこの記事について調べて欲しい'], ['pointer-neighbor-only', '通院した。\n\n記事 https://example.com/a\n\nこの記事の主張を調べて欲しい'], ['pointer-below', '通院した。\n\n以下の記事の主張を調べて欲しい\n\n記事 https://example.com/a\n\n薬が変わった。'], ['pointer-url-upper', '通院した。\n\n記事 https://example.com/a\n\nこのurlの主張を調べて欲しい'], ['pointer-joushi', '通院した。\n\n記事 https://example.com/a\n\n上記が本当か調べて欲しい'], ['pointer-long-neighbor', `${'あ'.repeat(600)}\n\nこの記事の主張を調べて欲しい`], ['not-pointer-inside', '通院した。\n\nAPC製のUPSを買いたい。その製品の寿命を調べて欲しい'], ['not-pointer-sonogo', '通院した。\n\nその後の電気代の推移を調べて欲しい'], ['not-pointer-uenoko', '通院した。\n\n上の子の塾の費用を調べて欲しい'], ['not-pointer-sorede', '通院した。\n\nそれで、安い保険を調べて欲しい'], ['not-pointer-namae', '通院した。\n\n名前の由来を調べて欲しい'], ['not-pointer-ika-list', '通院した。\n\n以下の条件でUPSを調べて欲しい\n- 1万円以下\n- 静音'], ['not-pointer-url-inside', '通院した。\n\nこの記事の主張を調べて欲しい\nhttps://example.com/a'], ['not-pointer-word-head', '通院した。\n\nこの本棚の耐震性を調べて欲しい'], ['not-pointer-sateoki', '通院した。\n\nそれはさておき、UPSの寿命を調べて欲しい'], ['not-pointer-dismiss', '通院した。\n\nその件とは別に、UPSの寿命を調べて欲しい'], ['not-pointer-guchi', '通院した。\n\n以上は愚痴です。UPSの寿命を調べて欲しい'], ['not-pointer-guchi-comma', '通院した。\n\n以上、愚痴でした。UPSの寿命を調べて欲しい'], ['pointer-mou-sukoshi', '記事 https://example.com/a\n\nこの件はもう少し詳しく調べて欲しい'], ['pointer-no-reverse', 'この記事の主張を調べて欲しい\n\n通院した。'], ['pointer-blank-paragraph', '記事 https://example.com/a\r\n\r\n\r\nこの記事の主張を調べて欲しい'], ['empty-paragraph', 'UPSの選び方\n\nこれ調べて欲しい'], ['head-blank-line', '調べて:\n\nUPSの選び方\n\n通院した。'], ['emoji-end', `${'あ'.repeat(800)}UPSを調べて欲しいね${'🎯'.repeat(100)}`], ['paragraph', `${'あ'.repeat(400)}\n\nUPSの選び方を調べて欲しい。\n\n${'い'.repeat(300)}`], ['long-paragraph', `${'う'.repeat(800)}UPSの選び方を調べて欲しい。${'え'.repeat(800)}`],
    ['emoji-paragraph', `${'🎯'.repeat(300)}UPSを調べて欲しい`], ['emoji-odd', `${'🎯'.repeat(300)}UPSを調べて欲しいね`], ['crlf', `${'あ'.repeat(450)}\r\n\r\nUPSを調べて欲しい\r\n\r\n${'い'.repeat(100)}`]]) {
    const match = core.memoResearchMatch(text);
    add('memo-research-question', name, { text, match: match ?? null }, match ? core.memoResearchQuestion(text, match) : null);
  }
  for (const [name, text] of [['this-about', 'これについて調べて欲しい'], ['kono-kiji', 'この記事の主張を調べて欲しい'], ['joki-honto', '上記が本当か調べて欲しい'], ['ika-kiji', '以下の記事の主張を調べて欲しい'], ['this-tte', 'これって本当か調べて欲しい'], ['mou-sukoshi', 'この件はもう少し詳しく調べて欲しい'], ['shikyu', 'これについて至急調べて欲しい'], ['shinrai', 'この記事、信頼できるか調べて欲しい'], ['kana-only', 'この件、どうするのがいいか調べて'], ['with-subject-kono-ken', 'この件、UPSの寿命を調べて'], ['with-subject', 'これについてUPSの観点で調べて欲しい'], ['ika-jouken', '以下の条件でUPSを調べて欲しい'], ['with-url', 'この記事の主張を調べて欲しい https://example.com/a'], ['next-line', 'この記事の主張を調べて欲しい\nhttps://example.com/a'], ['dismiss', 'その件とは別に、UPSの寿命を調べて欲しい'], ['word-head', 'この本棚の耐震性を調べて欲しい'], ['inside', 'APC製のUPSを買いたい。その製品の寿命を調べて欲しい'], ['plain', 'UPSの選び方を調べて欲しい']])
    add('memo-research-points-only', name, { text }, core.memoResearchPointsOnly(text));
  for (const now of ['2026-12-16T14:59:59Z', '2026-12-16T15:00:00Z', '2026-12-31T15:00:00Z', '2028-02-28T16:00:00Z'])
    add('today-in', now, { now }, core.todayIn('Asia/Tokyo', new Date(now)));
  return { schema_version: 1, note: '本体とFlutterクライアントで二重に持つ規則の試験データ。本体（TypeScript）の関数が返した答えをexpectedに書き、アプリ（Dart）が同じ答えになることを確かめる。scripts/export-rule-cases.mjsで作る。', rules: RULES, cases };
}

export const ruleCasesText = core => JSON.stringify(buildRuleCases(core), null, 2) + '\n';

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const core = await import('../packages/core/dist/index.js');
  await writeFile(RULE_CASES_PATH, ruleCasesText(core));
  console.log(`規則の試験データを書きました: ${RULE_CASES_PATH}`);
}
