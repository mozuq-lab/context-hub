import type { Command } from 'commander';
import { rebuildDashboard } from '../dashboard.js';
import { setDayClose, readDayCloses, currentDayNote, dayClosesByDate, DAY_NOTE_CHARS, DAY_NOTE_LINES, DAY_CLOSE_BACK_DAYS } from '../day-closes.js';
import { rebuildDigest } from '../digest.js';
import { dayCounts, dayView } from '../day-view.js';
import { lookingBack, LOOKING_BACK_PER_DAY } from '../looking-back.js';
import { calendarDateSchema } from '../happened.js';
import { todayIn } from '../item-schedules.js';
import { buildSomedayList, setSomedayReview, somedayStale, readSomedayReviews, SOMEDAY_REVIEW_DAYS, type SomedayReviewAction } from '../someday.js';
import { readProjectStatusChanges } from '../project-status.js';
import { Vault, hash } from '../storage.js';
import { buildWeeklyReview, daysSinceWeeklyReview, setWeeklyReview, WEEKLY_REVIEW_INTERVAL_DAYS } from '../weekly-review.js';
import { buildItemFlow, closedTotal, FLOW_GROWING_WEEKS, FLOW_WEEKS } from '../item-flow.js';
import { dateOrMonthsArg, output, type LoadConfig, type RegisterCommand } from '../cli-shared.js';

/** someday: 「いつかやる」の一覧を見直す。 */
export const registerSomeday: RegisterCommand = (program, config) => {
  const someday = program.command('someday').description(`「いつかやる」の一覧（移した項目・休止中のプロジェクト・置いたアイデア）を見直す。最後に見直した日の古い順に並び、${SOMEDAY_REVIEW_DAYS}日以上見直していないものに印が付く。AIは置きも始めもしない`);
  someday.command('list').description('「いつかやる」の一覧（最後に見直した日の古い順）')
    .action(async () => {
      const c = await config(), today = todayIn(c.timezone), list = await buildSomedayList(c, new Vault(c));
      output(list.entries.map(e => ({ ...e, stale: somedayStale(e, today) })));
    });
  someday.command('closed').description('しまったアイデア（始めた・やめたアイデア）の一覧（しまった日の新しい順）。戻すときは someday idea <idea-id> reopen')
    .action(async () => {
      const c = await config();
      output((await buildSomedayList(c, new Vault(c))).closed_ideas);
    });
  somedayReviewCommands(someday, config);
};

function somedayReviewCommands(someday: Command, config: LoadConfig): void {
  // 直前の記録を含めて受付IDにする。直前がCLIの同じ判断なら同じ受付IDで再送し、記録後の停止から回復する。
  const somedayReview = async (target: 'idea' | 'project', id: string, action: SomedayReviewAction, resume?: string | null) => {
    const c = await config(), vault = new Vault(c), on = todayIn(c.timezone), resumeOn = typeof resume === 'string' ? dateOrMonthsArg('再開を考える日', resume, on) : resume, tag = resumeOn === undefined ? '' : `:resume=${resumeOn ?? 'none'}`, last = (await readSomedayReviews(vault)).records.filter(r => r.target === target && r.target_id === id).at(-1);
    // 休止し直した後の見直しは、前の休止の間の同じ判断の再送ではない（前の休止の日は読まないので、別の記録にする）。
    const paused = target === 'project' ? (await readProjectStatusChanges(vault)).filter(c => c.project_id === id).at(-1) : undefined, again = last !== undefined && !(paused && Date.parse(paused.changed_at) > Date.parse(last.created_at));
    const event = again && last.source === 'cli' && last.action === action && last.on === on && last.resume_on === resumeOn && last.source_event_id ? last.source_event_id : `cli:someday:${target}:${id}:${action}:${on}:${last?.id ?? 'none'}${tag}`;
    const result = await setSomedayReview(c, { target, targetId: id, action, on, ...(resumeOn !== undefined ? { resumeOn } : {}), source: 'cli', sourceEventId: event });
    await rebuildDashboard(c);
    output(result);
  };
  someday.command('idea <idea-id> <action>').description('アイデアを「いつかやる」に置く（add）・見直したが今は始めない（keep）・始めたのでしまう（start。プロジェクトか行動は別に作る）・やめたのでしまう（drop）・しまったものをアイデアの一覧へ戻す（reopen）。start・dropは「いつかやる」に置いていないアイデアにも使える。しまったアイデアはアプリのアイデアの一覧と似ているアイデアの候補から外れる（検索には出る）。アイデアのファイルは書き換えない')
    .requiredOption('--confirm', 'アイデアを確認した本人による判断')
    .action(async (id, action) => {
      if (!['add', 'keep', 'start', 'drop', 'reopen'].includes(action)) throw new Error('actionはadd・keep・start・drop・reopenのどれかです');
      await somedayReview('idea', id, action);
    });
  someday.command('keep-project <project>').description('休止中のプロジェクトを見直し、今は再開しない（そのまま）と記録する。--resume-onで次に再開を考える日を決められる（省くと、先の日付はそのまま残り、日が来ていれば外れる）。再開・完了はproject statusで切り替える')
    .option('--resume-on <date>', '次に再開を考える日（YYYY-MM-DD か 1m・3m のような月数。その日にHOMEと週次レビューに出る）')
    .option('--clear-resume', '再開を考える日を外す')
    .requiredOption('--confirm', 'プロジェクトを確認した本人による判断')
    .action(async (id, opts: { resumeOn?: string; clearResume?: boolean }) => {
      if (opts.resumeOn !== undefined && opts.clearResume) throw new Error('--resume-onと--clear-resumeは一緒に指定できません');
      await somedayReview('project', id, 'keep', opts.clearResume ? null : opts.resumeOn);
    });
}

/** flow: 増えた項目と片付けた項目の週ごとの推移。 */
export const registerFlow: RegisterCommand = (program, config) => {
  program.command('flow').description(`増えた・片付けた: 直近${FLOW_WEEKS}週の、週ごとの片付けた数（完了・解決・定例の回・外した・いつかやるへ移した）とその週の残り・増えた数を、全体と置き場ごとに示す。残りはHOMEを作るたびに積むので、積む前の週はnull。残りが${FLOW_GROWING_WEEKS}週続けて増えている置き場にはgrowingが付く。モデルを使わず、記録は書かない`)
    .option('--project <id>', '1つの置き場だけを示す（プロジェクトID。プロジェクト未定は_unassigned）')
    .action(async (opts: { project?: string }) => {
      const c = await config(), flow = await buildItemFlow(c, new Vault(c));
      const rows = (weeks: typeof flow.weeks) => weeks.map(w => ({ ...w, closed_total: closedTotal(w.closed) }));
      if (opts.project) {
        const scope = flow.scopes.find(s => s.scope === opts.project);
        if (!scope) throw new Error('進行中のプロジェクトか、本人の行動のあるプロジェクト未定を指定してください');
        output({ ...scope, weeks: rows(scope.weeks) });
        return;
      }
      output({ weeks: rows(flow.weeks), scopes: flow.scopes.map(s => ({ scope: s.scope, title: s.title, ...(s.area ? { area: s.area } : {}), growing: s.growing, open: s.weeks.at(-1)?.open ?? null })) });
    });
};

/** weekly-review: 週次レビューの点検の一覧と、見直した記録。 */
export const registerWeeklyReview: RegisterCommand = (program, config) => {
  const weekly = program.command('weekly-review').description(`週次レビュー: 確認待ち・プロジェクト未定の行動・進行中のプロジェクト・停滞・連絡待ち・期日・いつかやるを順に点検する。${WEEKLY_REVIEW_INTERVAL_DAYS}日以上見直していなければHOMEで促す。見直した記録は本人の報告だけで作る`);
  weekly.command('show').description('点検の一覧（モデルを使わずに作る。アプリとREVIEW.mdの「週次レビューの点検」と同じ）')
    .action(async () => {
      const c = await config(), list = await buildWeeklyReview(c, new Vault(c));
      output({ ...list, days_since_last_review: daysSinceWeeklyReview(list, todayIn(c.timezone)) });
    });
  weekly.command('done').description('週次レビューを終えた（見直した）と記録し、HOMEとふりかえりを作り直す。同じ日の記録が既にあれば増やさない')
    .option('--on <date>', '見直した日（YYYY-MM-DD。既定は今日）')
    .requiredOption('--confirm', '点検を終えた本人による報告')
    .action(async opts => {
      const c = await config(), on = opts.on ?? todayIn(c.timezone);
      const result = await setWeeklyReview(c, { on, source: 'cli', sourceEventId: `cli:weekly-review:${on}` });
      await rebuildDigest(c);
      await rebuildDashboard(c);
      output(result);
    });
};

/** day: 1日の締めと、明日へのひとこと。 */
export const registerDay: RegisterCommand = (program, config) => {
  const day = program.command('day').description(`1日の締め: その日を締め、明日へのひとこと（任意・${DAY_NOTE_LINES}行・${DAY_NOTE_CHARS}文字以内）を残す。ひとことは次に締めるか消すまでHOMEの先頭に出て、ふりかえりにも載る。整理用のモデルへは渡さない`);
  dayCloseCommand(day, config);
  dayDismissCommand(day, config);
  dayListCommand(day, config);
  dayShowCommand(day, config);
  dayMonthCommand(day, config);
  dayLookingBackCommand(day, config);
};

function dayCloseCommand(day: Command, config: LoadConfig): void {
  day.command('close').description(`その日を締める。同じ日を締め直すと、最後の締めがその日の締めになる（${DAY_CLOSE_BACK_DAYS}日前までさかのぼれる）`)
    .option('--on <date>', '締める日（YYYY-MM-DD。既定は今日）')
    .option('--note <text>', '明日へのひとこと（改行は\\nではなく、実際の改行で書く）')
    .requiredOption('--confirm', 'その日を締めた本人による報告')
    .action(async opts => {
      const c = await config(), vault = new Vault(c), on = opts.on ?? todayIn(c.timezone), note = opts.note === undefined ? null : String(opts.note), last = (await readDayCloses(vault)).records.at(-1);
      // 直前の記録を含めて受付IDにする。同じ内容の再実行は同じ受付IDになり、記録を増やさない。
      const tag = `cli:day-close:${on}:${hash(JSON.stringify(note)).slice(0, 16)}:`, event = last?.source === 'cli' && last.source_event_id?.startsWith(tag) ? last.source_event_id : `${tag}${last?.id ?? 'none'}`;
      const result = await setDayClose(c, { action: 'close', on, note, source: 'cli', sourceEventId: event });
      await rebuildDigest(c);
      await rebuildDashboard(c);
      output(result);
    });
}

function dayDismissCommand(day: Command, config: LoadConfig): void {
  day.command('dismiss').description('表示中の明日へのひとことを消す（HOMEの先頭から外す。締めの記録は残る）')
    .requiredOption('--confirm', 'ひとことを読んだ本人による操作')
    .action(async () => {
      const c = await config(), current = currentDayNote((await readDayCloses(new Vault(c))).records);
      if (!current) throw new Error('消す明日へのひとことはありません');
      const result = await setDayClose(c, { action: 'dismiss', closeId: current.id, source: 'cli', sourceEventId: `cli:day-dismiss:${current.id}` });
      await rebuildDashboard(c);
      output(result);
    });
}

function dayListCommand(day: Command, config: LoadConfig): void {
  day.command('list').description('締めた日とひとことの一覧（新しい順）と、いまHOMEに出ているひとこと')
    .option('--limit <n>', '件数（既定14）', '14')
    .action(async opts => {
      const c = await config(), records = (await readDayCloses(new Vault(c))).records, limit = Math.max(1, Number(opts.limit) || 14);
      output({ current: currentDayNote(records) ?? null, closes: dayClosesByDate(records).reverse().slice(0, limit) });
    });
}

function dayShowCommand(day: Command, config: LoadConfig): void {
  day.command('show [date]').description('日付から振り返る: その日（YYYY-MM-DD。省くと今日）に書いたメモ・作業要約・行動、完了・解決と報告した項目、片付けた定例の回、締めと週次レビューを一度に表示する。出来事の日付で記録したメモはその日に数える。記録のある前後の日も示す。モデルを使わず、記録は書かない')
    .action(async date => {
      const c = await config();
      output(await dayView(c, date ?? todayIn(c.timezone)));
    });
}

function dayMonthCommand(day: Command, config: LoadConfig): void {
  day.command('month [month]').description('月（YYYY-MM。省くと今月）の、記録のある日ごとの件数（メモ・完了と解決・定例の回・締め・週次レビュー）。day showで開く日を選ぶのに使う')
    .action(async month => {
      const c = await config();
      output(await dayCounts(c, month ?? todayIn(c.timezone).slice(0, 7)));
    });
}

function dayLookingBackCommand(day: Command, config: LoadConfig): void {
  day.command('looking-back [date]').description(`前の今ごろ: その日（YYYY-MM-DD。省くと今日）の1か月前・3か月前・半年前・1年前に書いたメモ・作業要約を、各日${LOOKING_BACK_PER_DAY}件まで表示する（HOMEの「前の今ごろ」と同じ）。その月にない日にちの日は出さず、月の最終日に前の月の残りの日をまとめて出す。本文は伏せ字を通す。モデルを使わず、記録は書かない`)
    .action(async date => {
      const c = await config();
      output(await lookingBack(c, date === undefined ? {} : { today: calendarDateSchema.parse(date) }));
    });
}
