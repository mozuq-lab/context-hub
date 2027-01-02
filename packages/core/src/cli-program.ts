import { usesWork } from './work/activation.js';
import { Command } from 'commander';
import { loadConfig } from './config.js';
import { Vault } from './storage.js';
import { assertLegacyWritable, undoChangesItem } from './work/legacy-guard.js';
import { output, type LoadConfig, type RegisterCommand } from './cli-shared.js';
import { registerInit, registerAdd, registerCorrect } from './commands/capture.js';
import { registerProject } from './commands/project.js';
import { registerGoal } from './commands/goals.js';
import { registerWork } from './commands/work.js';
import { registerMigration } from './commands/migration.js';
import { registerReread } from './commands/reread.js';
import { registerItem } from './commands/item.js';
import { registerHistory, registerReferences, registerReference } from './commands/references.js';
import { registerRevisit } from './commands/revisits.js';
import { registerExcerpt } from './commands/excerpts.js';
import { registerGit } from './commands/git.js';
import { registerPerson } from './commands/person.js';
import { registerIdea } from './commands/idea.js';
import { registerSomeday, registerWeeklyReview, registerFlow, registerDay } from './commands/reviews.js';
import { registerConflict, registerBackup, registerDoctor } from './commands/maintenance.js';
import { registerOrganize, registerRetryOrganize, registerSkipOrganize, registerIngest, registerIntake, registerDigest, registerDashboard, registerSynthesize, registerCycle } from './commands/processing.js';
import { registerDecisions } from './commands/decisions.js';
import { registerMemo } from './commands/memo.js';
import { registerPeriod } from './commands/periods.js';
import { registerLinks } from './commands/links.js';
import { registerUndo } from './commands/undo.js';
import { registerFind, registerTags, registerAsk, registerResearch, registerResearchCancel, registerRecent, registerPending, registerResume, registerContext, registerBundle } from './commands/retrieval.js';
import { registerAppServer } from './commands/app-server.js';
import { registerPolicies, registerPolicy, registerRetire, registerCandidates, registerApprove, registerReject, registerPropose } from './commands/knowledge.js';

/**
 * `ctx --help`に並ぶ順。コマンドは群ごとのファイル（commands/）に置き、ここでは並び順だけを決める。
 * 並びを変えると`--help`の文面が変わる（test/cli-help.test.tsのスナップショットで確かめる）。
 */
const commands: RegisterCommand[] = [
  registerInit, registerAdd, registerProject, registerGoal, registerCorrect, registerMemo, registerWork, registerMigration, registerReread, registerItem, registerDecisions,
  registerHistory, registerReferences, registerReference, registerRevisit, registerExcerpt, registerGit, registerPerson, registerIdea,
  registerSomeday, registerWeeklyReview, registerFlow, registerDay, registerPeriod, registerConflict,
  registerOrganize, registerFind, registerTags, registerLinks, registerAsk, registerResearch, registerResearchCancel, registerRetryOrganize, registerSkipOrganize, registerIngest, registerAppServer, registerIntake, registerDigest, registerDashboard, registerSynthesize, registerCycle,
  registerRecent, registerPending, registerResume, registerContext, registerBundle,
  registerPolicies, registerPolicy, registerRetire, registerCandidates, registerApprove, registerReject, registerPropose, registerUndo,
  registerBackup, registerDoctor,
];

/** 旧項目の変更を伴うCLIだけ、端末の受付と同じロックで切り替えと排他する。 */
function legacyWrite(command: Command, args: unknown[]) {
  const parent = command.parent?.name(), name = command.name();
  if (parent === 'item') return !['list', 'show', 'load', 'candidates', 'delegated'].includes(name);
  if (command.parent?.parent?.name() === 'item') return name !== 'list';
  if (parent === 'ctx') return name === 'undo' && typeof args[0] === 'string' && undoChangesItem(args[0]);
  if (parent === 'decisions') return name === 'mark';
  if (parent === 'project') return name === 'merge' || name === 'unmerge';
  if (parent === 'memo') return name === 'split' || name === 'unsplit' || name === 'keep';
  return parent === 'day' && (name === 'close' || name === 'dismiss');
}

/** ctxのコマンド全体を組み立てる（解析・実行はcli.ts）。 */
export function createProgram(): Command {
  let guarded: Vault | undefined;
  class HubCommand extends Command {
    override createCommand(name?: string): Command { return new HubCommand(name); }
    override action(fn: Parameters<Command['action']>[0]): this {
      return super.action(async (...args: unknown[]) => {
        if (!legacyWrite(this, args)) {
          // 旧キーの一覧・詳細を、移行後の項目や委任の根拠にしない。
          if ((this.parent?.name() === 'item' || this.parent?.parent?.name() === 'item') && await usesWork(new Vault(await config()))) {
            return output({ notice: '旧版の項目の参照です。本人の一覧は ctx work で確認してください。' });
          }
          return fn.apply(this, args);
        }
        const vault = new Vault(await config());
        await vault.withLock(async () => {
          await assertLegacyWritable(vault);
          // 確認した保存先のまま実行し、失敗時も必ずロックを解放する。
          guarded = vault;
          try { await fn.apply(this, args); } finally { guarded = undefined; }
        }, 'intake');
      });
    }
  }
  const program = new HubCommand().name('ctx').description('Markdownを正本とする個人用AI Context Hub').version('0.1.0')
    .option('--config <path>', '設定ファイル')
    .option('--vault <path>', '明示的な保存先')
    .option('--state <path>', 'Vault外のローカル状態');
  const config: LoadConfig = async (overrides = {}) => {
    if (guarded) return guarded.config;
    const opts = program.opts();
    return loadConfig(opts.config, { ...(opts.vault ? { vaultPath: opts.vault } : {}), ...(opts.state ? { statePath: opts.state } : {}), ...overrides });
  };
  for (const register of commands) register(program, config);
  return program;
}
