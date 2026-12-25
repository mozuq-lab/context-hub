#!/usr/bin/env node
// 時計を進めて全テストを動かし、先の日付で落ちるテストを見つける。
// 使い方: npm run test:clock -- 2027-01-01T00:30+09:00   （名前でも指定できる: npm run test:clock -- new-year）
//         後ろにテストのファイルを並べると、そのファイルだけを動かす。
import { spawn } from 'node:child_process';
import { appendFile, mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { excluded } from './clock/excluded.mjs';
import { firstFailure, label, moments, parseMoment } from './clock/moments.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)), shift = pathToFileURL(join(root, 'scripts/clock/shift.mjs')).href;
/** 落ち始めの日を探すテストの上限（多いときは、共通の原因を先に直したほうが早い）。 */
const SEARCH_LIMIT = 10;
const wholeFiles = excluded.filter(e => !e.test).map(e => e.file);
const isExcluded = t => excluded.some(e => e.file === t.file && e.test === t.name);

/** 時計をその日時に合わせてテストを動かし、テストごとの結果を返す。 */
async function run(at, files, quiet) {
  const dir = await mkdtemp(join(tmpdir(), 'ctx-clock-'));
  try {
    const out = join(dir, 'result.json');
    const args = [join(root, 'node_modules/vitest/vitest.mjs'), 'run', ...files, ...wholeFiles.flatMap(f => ['--exclude', f]), ...(quiet ? [] : ['--reporter=dot']), '--reporter=json', `--outputFile.json=${out}`];
    const env = { ...process.env, CTX_CLOCK_SHIFT_MS: String(at - Date.now()), NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${shift}`].filter(Boolean).join(' ') };
    const code = await new Promise((resolve, reject) => spawn(process.execPath, args, { cwd: root, env, stdio: ['ignore', quiet ? 'ignore' : 'inherit', quiet ? 'ignore' : 'inherit'] }).on('error', reject).on('close', resolve));
    const raw = await readFile(out, 'utf8').catch(() => { throw new Error(`テストを動かせませんでした（終了コード ${code}）`); });
    const results = JSON.parse(raw).testResults.flatMap(suite => {
      const file = relative(root, suite.name).replaceAll('\\', '/');
      // 読み込みで落ちたファイルは、テストが1件も並ばない。
      if (suite.status === 'failed' && !suite.assertionResults.some(t => t.status === 'failed')) return [{ file, name: '（ファイルの読み込み・後始末）', failed: true, message: suite.message }];
      return suite.assertionResults.map(t => ({ file, name: t.fullName.trim(), failed: t.status === 'failed', message: t.failureMessages?.[0] ?? '' }));
    });
    if (!results.length) throw new Error('動かしたテストがありません');
    return { code, results };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

async function main() {
  const [value, ...files] = process.argv.slice(2);
  if (!value || value === '--help') { console.log(`使い方: npm run test:clock -- <日時（2027-01-01T00:30+09:00）か名前> [テストのファイル…]\n名前: ${Object.entries(moments).map(([k, m]) => `${k}（${m.title}）`).join('・')}`); return value ? 0 : 2; }
  const now = Date.now(), target = parseMoment(value, now), title = `${Object.hasOwn(moments, value) ? `${moments[value].title}・` : ''}${label(target)}（日本時間）`;
  console.log(`時計を ${title} に合わせて動かします。`);
  const { code, results } = await run(target, files, false);
  const failed = results.filter(t => t.failed && !isExcluded(t)), skipped = results.filter(t => t.failed && isExcluded(t));
  const passing = excluded.filter(e => e.test && results.some(t => t.file === e.file && t.name === e.test && !t.failed));

  // 同じファイル・同じ日時は1回だけ動かす。
  const cache = new Map();
  const failsAt = t => at => { const key = `${t.file}\n${at}`; if (!cache.has(key)) cache.set(key, run(at, [t.file], true)); return cache.get(key).then(r => r.results.some(x => x.name === t.name && x.failed)); };
  const lines = [];
  for (const [i, t] of failed.entries()) {
    const found = i < SEARCH_LIMIT && target > now ? await firstFailure(now, target, failsAt(t)) : undefined;
    const since = !found ? '落ち始めの日は調べていません' : { now: '今の日時でも落ちます', flaky: 'もう一度動かすと通りました（日付によらず、ときどき落ちます）', time: `この時刻なら ${label(found.at)} にも落ちます（日付より時刻による）`, date: `${label(found.at)} から落ちます` }[found.kind];
    lines.push(`- **${since}**: \`${t.file}\`「${t.name}」`, ...t.message.split('\n').slice(0, 1).map(m => `  - ${m.replace(/\u001b\[[0-9;]*m/g, '').slice(0, 300)}`));
  }
  const report = [`### ${failed.length ? '✗' : '✓'} ${title}`, '', failed.length ? `${results.length}件のうち${failed.length}件が落ちました。日付はどれも日本時間です。` : `${results.length}件のうち、落ちたものはありません。`, '', ...lines,
    ...(skipped.length ? ['', `時計を進めると必ず食い違うため数えなかったもの: ${skipped.length}件（理由は scripts/clock/excluded.mjs）`] : []),
    ...(passing.length ? ['', '外す一覧にあるのに通ったもの（ほかの日時でも通るなら一覧から消せます）:', ...passing.map(e => `- \`${e.file}\`「${e.test}」`)] : []), ''].join('\n');
  console.log(`\n${report}`);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${report}\n`);
  // テストの外の失敗（後始末の例外など）は、vitestの終了コードだけに出る。
  if (code && !failed.length && !skipped.length) { console.error('テストの外でエラーが起きました。上の出力を確かめてください。'); return 1; }
  return failed.length ? 1 : 0;
}
main().then(code => { process.exitCode = code; }, error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 2; });
