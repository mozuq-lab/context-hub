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
import { judge, readResults, resultReport, sinceLine } from './clock/report.mjs';

const root = fileURLToPath(new URL('..', import.meta.url)), shift = pathToFileURL(join(root, 'scripts/clock/shift.mjs')).href;
/** 落ち始めの日を探すテストの上限（多いときは、共通の原因を先に直したほうが早い）。 */
const SEARCH_LIMIT = 10;
/** 落ち始めの日を探す時間の上限。超えたら、残りは調べずに終える。 */
const SEARCH_MS = 10 * 60_000;
const wholeFiles = excluded.filter(e => !e.test).map(e => e.file);

/** 時計をその日時に合わせてテストを動かし、テストごとの結果を返す。 */
async function run(at, files, quiet) {
  const dir = await mkdtemp(join(tmpdir(), 'ctx-clock-'));
  try {
    const out = join(dir, 'result.json'), errors = join(dir, 'errors.json');
    const args = [join(root, 'node_modules/vitest/vitest.mjs'), 'run', ...files, ...wholeFiles.flatMap(f => ['--exclude', f]), ...(quiet ? [] : ['--reporter=dot']), '--reporter=json', `--reporter=${join(root, 'scripts/clock/errors-reporter.mjs')}`, `--outputFile.json=${out}`];
    const env = { ...process.env, CTX_CLOCK_SHIFT_MS: String(at - Date.now()), CTX_CLOCK_ERRORS: errors, NODE_OPTIONS: [process.env.NODE_OPTIONS, `--import=${shift}`].filter(Boolean).join(' ') };
    const code = await new Promise((resolve, reject) => spawn(process.execPath, args, { cwd: root, env, stdio: ['ignore', quiet ? 'ignore' : 'inherit', quiet ? 'ignore' : 'inherit'] }).on('error', reject).on('close', resolve));
    const raw = await readFile(out, 'utf8').catch(() => { throw new Error(`テストを動かせませんでした（終了コード ${code}）`); });
    const results = readResults(JSON.parse(raw), path => relative(root, path));
    if (!results.length) throw new Error('動かしたテストがありません');
    return { results, errors: JSON.parse(await readFile(errors, 'utf8')) };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

async function main() {
  const [value, ...files] = process.argv.slice(2);
  if (!value || value === '--help') { console.log(`使い方: npm run test:clock -- <日時（2027-01-01T00:30+09:00）か名前> [テストのファイル…]\n名前: ${Object.entries(moments).map(([k, m]) => `${k}（${m.title}）`).join('・')}`); return value ? 0 : 2; }
  const now = Date.now(), target = parseMoment(value, now), title = `${Object.hasOwn(moments, value) ? `${moments[value].title}・` : ''}${label(target)}（日本時間）`;
  console.log(`時計を ${title} に合わせて動かします。`);
  const { results, errors } = await run(target, files, false), outcome = judge(results, excluded, errors);
  // 探す途中で止まっても名前が残るよう、落ちたテストを先に出す。
  await report(resultReport(title, outcome));
  if (outcome.failed.length && target > now) {
    // 同じファイル・同じ日時は1回だけ動かす。
    const cache = new Map(), deadline = Date.now() + SEARCH_MS, late = Symbol('late');
    const failsAt = t => async at => {
      const key = `${t.file}\n${at}`;
      if (!cache.has(key)) { if (Date.now() > deadline) throw late; cache.set(key, run(at, [t.file], true)); }
      return (await cache.get(key)).results.some(x => x.name === t.name && x.status === 'failed');
    };
    const lines = [];
    for (const [i, t] of outcome.failed.entries()) lines.push(sinceLine(t, i < SEARCH_LIMIT ? await firstFailure(now, target, failsAt(t)).catch(e => { if (e !== late) throw e; return undefined; }) : undefined));
    await report(['#### どの日時から落ちるか（日本時間）', '', ...lines, ''].join('\n'));
  }
  return outcome.ok ? 0 : 1;
}
/** 手元の画面と、GitHub Actionsの実行サマリーに出す。 */
async function report(text) {
  console.log(`\n${text}`);
  if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${text}\n`);
}
main().then(code => { process.exitCode = code; }, error => { console.error(error instanceof Error ? error.message : error); process.exitCode = 2; });
