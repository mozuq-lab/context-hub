import { output, type RegisterCommand } from '../cli-shared.js';
import { Vault } from '../storage.js';
import { readActivation } from '../work/activation.js';
import { migrateWork, migrationActions, previewMigration } from '../work/migration.js';

export const registerMigration: RegisterCommand = (program, config) => {
  const command = program.command('work-migrate').description('本人の項目の引き継ぎを比較し、端末の確認後に切り替える');
  command.command('preview').description('差分と対応表を読む。保存もモデル呼び出しもしない').action(async () => {
    output(await previewMigration(await config()));
  });
  command.command('status').description('最後に確定した切り替え状態と確認番号を表示する').action(async () => {
    const vault = new Vault(await config());
    output(await vault.withLock(async () => await readActivation(vault) ?? { mode: 'comparison' }));
  });
  const labels = {
    apply: '差分を照合し、旧操作を止めて引き継ぎを準備する',
    activate: '確認した世代で新版の利用を開始する',
    pause: '書き込みを止め、検証済みの前の表示に戻す',
    resume: '本人操作から最新版を復旧して再開する',
    legacy: '新版での本人操作がない場合に限り従来の画面へ戻す',
  };
  for (const name of migrationActions) {
    const step = command.command(name).description(labels[name]).requiredOption('--confirm <plan>', '本人が確認した差分の確認番号');
    if (name === 'activate' || name === 'resume') step.requiredOption('--devices-ready', '全端末の更新と同期、未反映の入力を確認済み');
    step.action(async opts => output(await migrateWork(await config(), name, opts.confirm, opts.devicesReady)));
  }
};
