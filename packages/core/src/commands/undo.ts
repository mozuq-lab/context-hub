import { undoAnswer, undoableAnswers } from '../answer-undo-actions.js';
import { rebuildDashboard } from '../dashboard.js';
import { output, positive, type RegisterCommand } from '../cli-shared.js';

/** undo: 反映されたあとの答えを取り消す。IDを省くと、取り消せる答えを新しい順に出す。 */
export const registerUndo: RegisterCommand = (program, config) => {
  program.command('undo [answer-id]').description('反映されたあとの答えを取り消す（方針の候補を外した・プロジェクト案を作らない・「片付いたかも」「返事が来たかも」の見送り・定例の今回の完了と見送り・答え合わせの答え）。IDを省くと、最近の答えをIDと一緒に出す')
    .option('--confirm', '取り消す答えを確認した本人による操作')
    .option('--limit <n>', '一覧の件数', positive, 20)
    .action(async (answerId: string | undefined, opts: { confirm?: boolean; limit: number }) => {
      const c = await config();
      if (answerId === undefined) { output(await undoableAnswers(c, opts.limit)); return; }
      if (!opts.confirm) throw new Error('答えを確かめて、--confirmを付けて実行してください');
      const result = await undoAnswer(c, { answerId, source: 'cli', sourceEventId: `cli:undo:${answerId}` });
      await rebuildDashboard(c);
      output(result);
    });
};
