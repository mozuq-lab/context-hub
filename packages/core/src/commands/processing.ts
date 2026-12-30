import { Option } from 'commander';
import { runCycle, cycleOutcome } from '../cycle.js';
import { rebuildDashboard } from '../dashboard.js';
import { rebuildDigest } from '../digest.js';
import { ingest, archiveIntake, INTAKE_ARCHIVE_DIR, INTAKE_ARCHIVE_MIN_DAYS, INTAKE_ARCHIVE_DEFAULT_DAYS, INTAKE_ARCHIVE_BATCH } from '../intake.js';
import { INTAKE_SETTLE_MS, watchIntake } from '../intake/watch.js';
import { vaultUsage } from '../vault-usage.js';
import { organize } from '../organize.js';
import { setOrganizeSkip } from '../organize-skips.js';
import { requestOrganizeRetry } from '../organize-retries.js';
import { previewSynthesis, runSynthesis } from '../synthesis.js';
import { waitingForLocks } from '../storage.js';
import { readReceipts } from '../views.js';
import { askClient, organizeClient, output, positive, researchAgent, synthesisClient, type RegisterCommand } from '../cli-shared.js';

/** organize: 未処理の入力をモデルで整理する。 */
export const registerOrganize: RegisterCommand = (program, config) => {
  program.command('organize').description('未処理入力を整理')
    .option('--limit <n>', '処理上限', positive)
    .option('--dry-run', '対象一覧のみ。モデル/書き込みなし')
    .option('--retry-failed', '失敗分を再処理')
    .option('--id <id>', '指定入力を処理')
    .option('--quiet-empty', '0件時にNO_REPLYを返す')
    .addOption(new Option('--thinking <level>', '推論の思考水準。設定organize.llm.thinkingを上書き').choices(['off', 'minimal', 'low', 'medium', 'high']))
    .action(async opts => {
      const c = await config(opts.thinking ? { organize: { llm: { thinking: opts.thinking } } } : {});
      const result = await organize(c, organizeClient(c), { limit: opts.limit, dryRun: opts.dryRun, retryFailed: opts.retryFailed, id: opts.id });
      // 試し実行は何も処理しないので、整理する予定のメモがあれば一覧を出す。
      const empty = result.dryRun ? result.inputIds.length === 0 && !result.recovered : result.processed === 0 && result.failed === 0;
      output(opts.quietEmpty && empty ? 'NO_REPLY' : result);
      if (result.failed > 0) process.exitCode = 1;
    });
};

/** retry-organize: 整理に失敗したメモ1件のやり直しを頼む。 */
export const registerRetryOrganize: RegisterCommand = (program, config) => {
  program.command('retry-organize <input-id>').description('整理（AIの読み取り）に失敗したメモ1件のやり直しを頼み、次の整理（cycle）で1回だけ試す。organize --retry-failedと違い、選んだ1件だけを対象にし、organize.maxAttemptsには縛られない')
    .requiredOption('--confirm', '失敗したメモを確認した本人による依頼')
    .action(async (id) => {
      const c = await config();
      const receipt = (await readReceipts(c)).find(r => r.input_id === id);
      const result = await requestOrganizeRetry(c, { inputId: id, attempts: receipt?.attempts ?? 1, source: 'cli' });
      await rebuildDashboard(c);
      output(result);
    });
};

/** skip-organize: メモ1件を、整理（AIの読み取り）の対象から外す・戻す。 */
export const registerSkipOrganize: RegisterCommand = (program, config) => {
  program.command('skip-organize <input-id>').description('整理（AIの読み取り）に失敗したか、まだ整理していないメモ1件に「読まなくてよい」の印を付ける（メモは残り、検索や記録に聞くではこれまでどおり使う）')
    .option('--undo', '印を外し、次の整理（cycle）で1回読み取る')
    .requiredOption('--confirm', 'メモを確認した本人による操作')
    .action(async (id, opts) => {
      const c = await config();
      const result = await setOrganizeSkip(c, { inputId: id, action: opts.undo ? 'unskip' : 'skip', source: 'cli' });
      await rebuildDashboard(c);
      output(result);
    });
};

/** ingest: 同期受付ファイルを正式に保存する。 */
export const registerIngest: RegisterCommand = (program, config) => {
  program.command('ingest').description('同期受付ファイルを正式保存')
    .option('--limit <n>', '受付操作の上限', positive)
    .option('--dry-run', '書き込みなし')
    .option('--watch', '動き続けて受付フォルダーを見張り、依頼が届いて落ち着いたら受付とHOMEの作り直しだけを行う（モデルは呼ばない）')
    .option('--answer', '--watchで、受け付けた後に、アプリから届いた問い（記録に聞く）へ続けて答える（モデルを呼ぶ。上限は設定のask.dailyLimit）')
    .option('--settle <秒>', `--watchで、最後の依頼が届いてから受け付けるまでの秒数（既定${INTAKE_SETTLE_MS / 1000}。アプリの「取り消す」の12秒より長くする）`, positive)
    .action(async opts => {
      if (opts.settle !== undefined && !opts.watch) throw new Error('--settleは--watchと一緒に指定してください');
      if (opts.answer && !opts.watch) throw new Error('--answerは--watchと一緒に指定してください');
      if (opts.watch) {
        if (opts.limit !== undefined || opts.dryRun) throw new Error('--watchは--limit・--dry-runと一緒に指定できません');
        await config(); // 起動時の設定の誤りは、見張りを始めずに終わる。
        const line = (value: object) => process.stdout.write(`${JSON.stringify({ at: new Date().toISOString(), ...value })}\n`);
        await watchIntake(() => config(), { ...(opts.settle ? { settleMs: opts.settle * 1000 } : {}), onRun: line, onProblem: problem => line({ problem }), ...(opts.answer ? { answerClient: askClient, onAnswer: (run: object) => line({ ask: run }) } : {}) });
        return;
      }
      const result = await waitingForLocks(async () => ingest(await config(), { limit: opts.limit, dryRun: opts.dryRun }));
      output(result);
      if (result.rejected || result.blocked) process.exitCode = 1;
    });
};

/** intake: 受け付けた依頼の手入れ（古い依頼をまとめて、アプリの読取の上限に近づかないようにする）。 */
export const registerIntake: RegisterCommand = (program, config) => {
  const intake = program.command('intake').description('受け付けた依頼の手入れ（アプリの読取の上限に近づかないよう、古い依頼をまとめる）');
  intake.command('archive').description(`受け付けてから日数の過ぎた依頼のファイルと受領記録を、${INTAKE_ARCHIVE_DIR}/の受付の月ごとの1ファイルへまとめて消す（本文と受領記録はまとめに残る。--confirmなしは数えるだけ）`)
    .option('--older-than <days>', `受け付けてからの日数（${INTAKE_ARCHIVE_MIN_DAYS}〜3650。省略時は設定のintake.archiveAfterDays、なければ${INTAKE_ARCHIVE_DEFAULT_DAYS}）`, positive)
    .option('--limit <n>', `1回にまとめる上限（既定${INTAKE_ARCHIVE_BATCH}。残りは次の回）`, positive)
    .option('--confirm', '本人による操作（省くと書き込まずに数だけ示す）')
    .action(async opts => {
      const c = await config();
      const result = await archiveIntake(c, { olderThanDays: opts.olderThan, limit: opts.limit, dryRun: !opts.confirm });
      if (!result.dryRun && (result.archived || result.cleaned)) await rebuildDashboard(c);
      const usage = await vaultUsage(c);
      output({ ...result, vault_files: { files: usage.files, bytes: usage.bytes, limits: usage.limits, recent_files: usage.recentFiles, days_to_limit: usage.daysToLimit } });
    });
};

/** digest: 直近の期間のふりかえりREVIEW.mdを作る。 */
export const registerDigest: RegisterCommand = (program, config) => {
  program.command('digest').description('直近の期間のふりかえりREVIEW.mdを生成')
    .option('--days <n>', '集計日数（既定は設定のretrieve.digestDays）', positive)
    .action(async opts => output(await rebuildDigest(await config(), opts.days ? { days: opts.days } : {})));
};

/** dashboard: HOMEを作る。 */
export const registerDashboard: RegisterCommand = (program, config) => {
  program.command('dashboard').description('プロジェクト一覧と処理状況のHOMEを生成')
    .action(async () => output(await rebuildDashboard(await config())));
};

/** synthesize: 週次の統合を実行する。 */
export const registerSynthesize: RegisterCommand = (program, config) => {
  program.command('synthesize').description('週次の統合を実行（たまったメモをまとめて読み直し、気づきをふりかえりとHOMEへ出す）。設定のsynthesis.enabledが必要')
    .option('--force', '間隔・新しい入力の有無にかかわらず実行')
    .option('--dry-run', '渡す件数と送る量だけを表示。モデル/書き込みなし')
    .addOption(new Option('--thinking <level>', '思考の深さ。設定synthesis.thinkingを上書き').choices(['off', 'minimal', 'low', 'medium', 'high']))
    .action(async opts => {
      const c = await config(opts.thinking ? { synthesis: { thinking: opts.thinking } } : {});
      if (opts.dryRun) {
        output(await previewSynthesis(c, { force: opts.force === true }));
        return;
      }
      if (!c.synthesis.enabled) throw new Error('週次の統合は無効です。設定のsynthesis.enabledをtrueにしてから実行してください');
      const result = await runSynthesis(c, synthesisClient(c), { force: opts.force === true });
      if (result.ran) {
        await rebuildDigest(c);
        await rebuildDashboard(c);
      }
      output(result);
      if (result.ran && result.status === 'failed') process.exitCode = 1;
    });
};

/** cycle: 受付・整理・再関連付け・HOME生成をまとめて行う（定期実行の入口）。 */
export const registerCycle: RegisterCommand = (program, config) => {
  program.command('cycle').description('受付・整理・再関連付け・HOME生成')
    .option('--limit <n>', '整理と回復の合計上限', positive)
    .option('--dry-run', '書き込みとモデル呼び出しなし')
    .option('--retry-failed', '失敗分を再試行')
    .option('--quiet-empty', '新規処理と失敗がない場合NO_REPLY')
    .addOption(new Option('--thinking <level>', '思考水準').choices(['off', 'minimal', 'low', 'medium', 'high']))
    .action(async opts => {
      const c = await config(opts.thinking ? { organize: { llm: { thinking: opts.thinking } } } : {});
      const result = await runCycle(c, organizeClient(c), { limit: opts.limit, dryRun: opts.dryRun, retryFailed: opts.retryFailed }, { synthesisLlm: synthesisClient(c), askLlm: askClient(c), researchAgent: researchAgent(c) });
      // 問いへの答え・下書き・経緯・資料棚・人ごとの見返し・古い依頼のまとめの失敗も、黙って成功にしない（結果を出し、終了コードを1にする）。
      const { empty, failed } = cycleOutcome(result);
      output(opts.quietEmpty && empty ? 'NO_REPLY' : result);
      if (failed) process.exitCode = 1;
    });
};
