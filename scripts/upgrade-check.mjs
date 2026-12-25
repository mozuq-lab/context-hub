// 前の版で作ったVaultを、今の作業ツリーの版で動かして、記録が失われないことを確かめる。
//   npm run upgrade-check                       … 決めた古い版と、mainの分岐元の2つから
//   npm run upgrade-check -- --from <commit>    … 指定した版から（複数可）。--keepで作業フォルダーを残す
// 前の版はgit worktreeで取り出して別にビルドし、別のプロセスで見本のVault（架空の記録だけ）を作る。モデルはMockLlmだけで、外部には接続しない
// （前の版の依存の取得にnpmを使うほかは）。確かめること:
//   1. 前からある原文・本人の記録・受領記録・定義が1バイトも変わらない
//   2. 片付いていない項目と、項目に付けた印（期日・連絡待ちなど）が1件も減らない。更新の前に届いていた依頼も受け付ける
//      項目一覧に出ない記録（節目・数字・懸念・資料など）の名前が、載っていた生成物に残る
//   3. doctorに新しい指摘が出ない（動かす前と後）
//   4. 続けて2回目を動かしても、何も書き換わらない
// 意図した変更は scripts/upgrade/compare.mjs の intended に、理由とPRを添えて足す。
import { execFile } from 'node:child_process';
import { appendFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, promisify } from 'node:util';
import { changedLines, compareNames, compareSettled, compareUpgrade, newIssues, snapshot } from './upgrade/compare.mjs';

const run = promisify(execFile), repo = resolve(dirname(fileURLToPath(import.meta.url)), '..');
/** 決めた古い版（2026-11-23。項目の印がまだ少なく、似た行のまとめ・手順・節目などがない版）。数か月ごとに新しくする。 */
const BASELINE = '1ac2a92a3ff58e6970f11f85d123cf271a913bac';
const { values } = parseArgs({ options: { from: { type: 'string', multiple: true }, keep: { type: 'boolean' } } });
const git = async (...args) => (await run('git', args, { cwd: repo })).stdout.trim();
const node = async (script, ...args) => {
  try { return JSON.parse((await run(process.execPath, [join(repo, 'scripts/upgrade', script), ...args], { maxBuffer: 64 * 1024 * 1024 })).stdout); }
  catch (error) { throw new Error(`${script} ${args.at(-1)} が失敗しました\n${error.stderr || error.message}`); }
};
const npm = (cwd, ...args) => run('npm', args, { cwd, maxBuffer: 64 * 1024 * 1024, shell: process.platform === 'win32' });
const dist = root => join(root, 'packages/core/dist/index.js');
const today = () => new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Tokyo' }).format(new Date());

/** 1つの前の版について、見本を作り、今の版で動かして比べる。 */
async function check(commit, work) {
  const old = join(work, `old-${commit.slice(0, 12)}`), root = join(work, `vault-${commit.slice(0, 12)}`), vault = join(root, 'vault');
  await git('worktree', 'add', '--detach', old, commit);
  try {
    await npm(old, 'ci', '--ignore-scripts', '--no-audit', '--no-fund');
    await npm(old, 'run', 'build', '--workspace', '@context-hub/core');
    await mkdir(root, { recursive: true });
    const sample = await node('sample.mjs', dist(old), root), before = await snapshot(vault);
    const issuesBefore = await node('apply.mjs', dist(old), root, 'doctor');
    const current = dist(repo), doctorFirst = await node('apply.mjs', current, root, 'doctor');
    const first = await node('apply.mjs', current, root, 'cycle'), after = await snapshot(vault), doctorAfter = await node('apply.mjs', current, root, 'doctor');
    // 日付が変わった瞬間に当たると、期日の表示などが変わるので、2回とも同じ日になるまで動かす。
    let settledFrom = after, settled, on;
    const later = [];
    do { on = today(); if (settled) settledFrom = settled; later.push(await node('apply.mjs', current, root, 'cycle')); settled = await snapshot(vault); } while (on !== today());
    const problems = [
      ...newIssues(issuesBefore, doctorFirst), ...newIssues([...issuesBefore, ...doctorFirst], doctorAfter),
      ...[first, ...later].flatMap(r => r.errors).map(e => `新しい版の処理が失敗しました: ${e}`),
      ...(first.rejected || first.failed ? [`更新の前に届いた依頼を処理できませんでした（受付の拒否 ${first.rejected}件・整理の失敗 ${first.failed}件）`] : []),
      ...(first.accepted === sample.pending ? [] : [`更新の前に届いた依頼 ${sample.pending}件のうち、受け付けたのは${first.accepted}件です`]),
      ...(later.some(r => r.rejected || r.failed) ? ['続けて動かした2回目で、受付の拒否か整理の失敗が出ました'] : []),
      ...compareUpgrade(before, after), ...compareNames(before, after, sample.names), ...compareSettled(settledFrom, settled),
    ];
    const open = Object.values(before.lists).flatMap(l => l.items ?? []).filter(i => !i.resolution).length;
    return { problems, sample, open, files: Object.keys(before.files).length, lines: changedLines(before, after) };
  } finally {
    if (!values.keep) await git('worktree', 'remove', '--force', old).catch(() => {});
  }
}

/** mainの分岐元。mainへ取り込んだ後（HEADがmainそのもの）は、取り込む前の版（最初の親）と比べる。 */
async function branchPoint() {
  const [base, head] = [await git('merge-base', 'HEAD', 'origin/main'), await git('rev-parse', 'HEAD')];
  return base === head ? git('rev-parse', 'HEAD^1') : base;
}
const refs = values.from ?? [BASELINE, await branchPoint()];
const commits = [...new Set(await Promise.all(refs.map(r => git('rev-parse', '--verify', `${r}^{commit}`))))];
const work = await mkdtemp(join(tmpdir(), 'ctx-upgrade-'));
let failed = false;
try {
  // worktreeの登録がぶつからないよう、1つずつ動かす。
  for (const commit of commits) {
    const label = await git('log', '-1', '--format=%h（%cs）', commit), started = Date.now();
    const { problems, sample, open, files, lines } = await check(commit, work);
    failed ||= problems.length > 0;
    process.stdout.write(`${problems.length ? '✗' : '✓'} ${label} から: 依頼${sample.requests}件・ファイル${files}件・片付いていない項目${open}件（${Math.round((Date.now() - started) / 1000)}秒）\n${problems.map(p => `  - ${p}\n`).join('')}`);
    if (sample.skipped.length) process.stdout.write(`  この版にない依頼: ${sample.skipped.join('・')}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, [
      `### ${problems.length ? '失敗' : '成功'}: ${label} のVaultを今の版で動かす`, '', ...problems.map(p => `- ${p}`), '',
      `<details><summary>生成物の行の違い（参考。${lines.length}行）</summary>`, '', '~~~~~~~~~~diff', ...lines.slice(0, 400), '~~~~~~~~~~', '</details>', '',
    ].join('\n'));
    else if (lines.length) process.stdout.write(`  生成物の行の違い: ${lines.length}行（参考。--keepで残した作業フォルダーで確かめられます）\n`);
  }
} finally {
  if (values.keep) process.stdout.write(`作業フォルダー: ${work}（使い終わったら git worktree remove で消してください）\n`);
  else await rm(work, { recursive: true, force: true });
}
if (failed) { process.stdout.write('\n前の版のVaultから失われるものがあります。直すか、意図した変更なら scripts/upgrade/compare.mjs の intended に理由とPRを添えて足してください。\n'); process.exitCode = 1; }
