// 新しい版の本体で、前の版のVaultを点検して動かす（upgrade-check.mjsが別プロセスで動かす）。
//   node scripts/upgrade/apply.mjs <packages/core/dist/index.js> <作業フォルダー> doctor|cycle
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const [corePath, root, command] = process.argv.slice(2);
const core = await import(pathToFileURL(corePath).href);
const config = core.defaultConfig(join(root, 'vault'), join(root, 'state'));
if (command === 'doctor') process.stdout.write(JSON.stringify((await core.doctor(config)).issues) + '\n');
else {
  const { intake, organize, ...rest } = await core.runCycle(config, new core.MockLlm());
  // 派生物の失敗は{error}で返る（cycleは止まらない）。
  const errors = Object.entries(rest).flatMap(([name, value]) => value && typeof value === 'object' && 'error' in value ? [`${name}: ${value.error}`] : []);
  process.stdout.write(JSON.stringify({ accepted: intake.accepted, rejected: intake.rejected, deferred: intake.deferred ?? 0, failed: organize.failed, processed: organize.processed, errors }) + '\n');
}
