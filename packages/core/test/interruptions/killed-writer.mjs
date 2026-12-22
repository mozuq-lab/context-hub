// killed.test.ts が別のプロセスで動かす受付。決めた回の書き込みの途中で、自分をSIGKILLで止める（後始末もロックの解除もしない）。
// 引数: 設定のJSON、止める回（1から。手前まで書いて、一時ファイルを残して止まる）。ビルドしたdistを使う。
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { ingest } from '../../dist/intake.js';
import { Vault } from '../../dist/storage.js';

const config = JSON.parse(process.argv[2]), stopAt = Number(process.argv[3]);
let writes = 0;
for (const name of ['write', 'create', 'remove', 'copyFileIn']) {
  const original = Vault.prototype[name];
  Vault.prototype[name] = async function (...args) {
    if (++writes === stopAt) {
      if (name !== 'remove') await writeFile(join(dirname(await this.path(args[0], true)), `.ctx-tmp-${randomUUID()}`), '途中');
      process.kill(process.pid, 'SIGKILL');
      await new Promise(() => {});
    }
    return original.apply(this, args);
  };
}
await ingest(config);
