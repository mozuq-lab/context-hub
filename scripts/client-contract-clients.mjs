// client-contractジョブで試すアプリの版（matrix）を決める。空は既定ブランチ、もう1つは公開中のいちばん新しい版。
// 使い方: node scripts/client-contract-clients.mjs <所有者/リポジトリ>
// GITHUB_OUTPUTがあれば clients=<JSON> を書く。公開版を決められないときは、既定ブランチだけを書いて終了コード1で終わる（検査を減らしたことを隠さない）。
import { appendFileSync } from 'node:fs';
import { annotation } from './client-contract/report.mjs';
import { latestRelease } from './client-contract/release.mjs';

const repo = process.argv[2];
if (!/^[\w.-]+\/[\w.-]+$/.test(repo ?? '')) { console.error('使い方: node scripts/client-contract-clients.mjs <所有者/リポジトリ>'); process.exit(2); }
const write = clients => {
  console.log(`clients=${JSON.stringify(clients)}`);
  if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `clients=${JSON.stringify(clients)}\n`);
};
const pause = ms => new Promise(done => setTimeout(done, ms));

let problem = '';
for (let attempt = 0; attempt < 3; attempt++) {
  if (attempt) await pause(attempt * 3000);
  try {
    const response = await fetch(`https://api.github.com/repos/${repo}/releases?per_page=100`, {
      headers: { accept: 'application/vnd.github+json', ...(process.env.GITHUB_TOKEN ? { authorization: `Bearer ${process.env.GITHUB_TOKEN}` } : {}) },
      signal: AbortSignal.timeout(15_000),
    });
    if (!response.ok) { problem = `HTTP ${response.status}`; continue; }
    const tag = latestRelease(await response.json());
    if (tag) { write(['', tag]); process.exit(0); }
    problem = '公開中の版（vX.Y.Z）がありません'; break;
  } catch (error) { problem = error instanceof Error ? error.message : String(error); }
}
write(['']);
console.log(annotation('error', '公開中のアプリの版を決められません', `${repo} のReleaseを読めなかったため、公開版との互換は確かめていません（既定ブランチだけを確かめます）: ${problem}`));
process.exit(1);
