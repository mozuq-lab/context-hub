import type { RegisterCommand } from '../cli-shared.js';
import { cliEventId, output } from '../cli-shared.js';
import { rebuildDashboard } from '../dashboard.js';
import { todayIn } from '../item-schedules.js';
import { PERIOD_NOTE_CHARS, PERIOD_NOTE_LINES, periodText, periodView, readPeriodNotes, setPeriodNote } from '../period-review.js';
import { hash, Vault } from '../storage.js';

/** period: 月と年のふりかえりと、本人のひとこと。 */
export const registerPeriod: RegisterCommand = (program, config) => {
  const period = program.command('period').description('月と年のふりかえり: 終えたプロジェクト・越えた節目・閉じた目標・決めたことと答え合わせ・片付けた項目・数字の始めと終わりを、プロジェクトをまたいで読む。モデルを使わない');
  period.command('show [period]', { isDefault: true }).description('月（YYYY-MM）か年（YYYY）のふりかえりを表示する（省くと今月。記録は書かない）。片付けた項目は、取りかかり中が長かったものと決めた理由のあるものだけを並べ、残りは件数で示す')
    .option('--all', '片付けた項目を全部並べる').option('--json', 'JSONで出す')
    .action(async (value: string | undefined, opts: { all?: boolean; json?: boolean }) => {
      const c = await config(), view = await periodView(c, value ?? todayIn(c.timezone).slice(0, 7));
      output(opts.json ? view : periodText(view, { personal: true, all: opts.all === true }));
    });
  period.command('note <period>').description(`月か年のひとこと（${PERIOD_NOTE_LINES}行・${PERIOD_NOTE_CHARS}文字以内）を残す。次の月・年を開くと先頭に出る。書き直すと置き換わる。整理用のモデルへは渡さない`)
    .option('--text <text>', 'ひとこと（改行は\\nではなく、実際の改行で書く）').option('--clear', '前に書いたひとことを消す')
    .requiredOption('--confirm', '振り返った本人による記録')
    .action(async (value: string, opts: { text?: string; clear?: boolean }) => {
      if ((opts.text === undefined) === (opts.clear !== true)) throw new Error('--textか--clearのどちらかを指定してください');
      const c = await config(), note = opts.clear ? null : opts.text!, { records } = await readPeriodNotes(new Vault(c));
      const result = await setPeriodNote(c, { period: value, note, source: 'cli', sourceEventId: cliEventId(`cli:period-note:${value}:${hash(JSON.stringify(note)).slice(0, 16)}`, records.filter(r => r.period === value)) });
      await rebuildDashboard(c);
      output(result);
    });
};
