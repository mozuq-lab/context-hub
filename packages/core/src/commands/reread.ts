import { Option } from 'commander';
import { organizeClient, output, positive, type RegisterCommand } from '../cli-shared.js';
import { pastReadings, rereadWork } from '../work/reread.js';

export const registerReread: RegisterCommand = (program, config) => {
  program.command('work-reread <action>').description('過去の読み取りを検索（history）、再整理の事前確認（preview）、実行（run）・再開（resume）、差分を適用（apply）・切り戻し（rollback）')
    .requiredOption('--from <day>', '最初の業務日（YYYY-MM-DD）')
    .requiredOption('--to <day>', '最後の業務日（YYYY-MM-DD）')
    .requiredOption('--project <id>', '本人が指定したプロジェクトID。所属未定は _unassigned')
    .requiredOption('--purpose <purpose>', '対象用途（memo）')
    .requiredOption('--rules <version>', '規則版（1）')
    .addOption(new Option('--mode <mode>', '既存の読み取りで再集計（recount）またはモデルで再抽出（extract）').choices(['recount','extract']).makeOptionMandatory())
    .option('--query <text>', '過去の読み取りから検索する文')
    .option('--check <hash>', '直前の確認結果。実行・再開、適用、切り戻しごとに異なる')
    .option('--confirm', '本人が対象と操作を確認した')
    .option('--allow-paid', '再抽出のモデル送信と費用を許可する')
    .option('--unit-yen <amount>', 'モデル1回あたりの見積額（円）。実モデルでは必須', Number)
    .option('--limit <n>', '1回に処理する件数の上限', positive)
    .action(async (action, opts) => {
      if (!['history', 'preview', 'run', 'resume', 'apply', 'rollback'].includes(action)) throw new Error('再整理の操作を確認してください');
      const { from, to, project, purpose, rules, mode, query, ...options } = opts;
      const scope = { from, to, project, purpose, rules, mode };
      if (action !== 'history' && query !== undefined) throw new Error('検索語は history だけで指定できます');
      const c = await config();
      if (action === 'history') return output(await pastReadings(c, scope, query));
      const model = mode === 'extract' && (action === 'run' || action === 'resume') && opts.allowPaid ? organizeClient(c) : undefined;
      output(await rereadWork(c, scope, { action, ...options }, model));
    });
};
