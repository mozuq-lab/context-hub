import { output, type RegisterCommand } from '../cli-shared.js';
import { projectIdSchema } from '../projects.js';
import { readPublicWork } from '../work/public.js';
import { refreshWork } from '../work/publication.js';

/** MCPと同じ範囲を返す。再集計は本人が明示したときだけ行う。 */
export const registerWork: RegisterCommand = (program, config) => {
  program.command('work').description('本人の行動・問い・決定と共有した今日の選択をJSONで表示する')
    .option('--refresh', '一覧を再集計してから読む（モデルは呼び出さない）')
    .option('--project <id>', 'このプロジェクトだけを表示する')
    .option('--query <text>', '検索語で絞る（500文字まで）')
    .option('--candidates', '未採用の候補を別に表示する')
    .action(async (opts: { refresh?: boolean; project?: string; query?: string; candidates?: boolean }) => {
      if (opts.project !== undefined && !projectIdSchema.safeParse(opts.project).success) throw new Error('プロジェクトIDの形が不正です');
      if (opts.query !== undefined && (!opts.query.trim() || opts.query.length > 500)) throw new Error('検索語は空白だけにせず500文字以内で入力してください');
      const c = await config();
      if (opts.refresh) await refreshWork(c);
      output(await readPublicWork(c, { project_id: opts.project, query: opts.query?.trim(), candidates: opts.candidates }, 'handoff'));
    });
};
