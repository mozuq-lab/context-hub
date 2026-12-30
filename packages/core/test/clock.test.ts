import { expect, test } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { excluded } from '../../../scripts/clock/excluded.mjs';
import { judge, readResults, resultReport, sinceLine } from '../../../scripts/clock/report.mjs';
import { firstFailure, label, moments, parseMoment } from '../../../scripts/clock/moments.mjs';

/** 時計を進めて全テストを動かす仕組み（scripts/test-clock.mjs）と、テストの「今日」の作り方の確かめ。 */
const root = resolve(import.meta.dirname, '../../..');
const source = (file: string) => readFileSync(join(root, file), 'utf8');

test('時計のずれは「今」だけにかかり、起動した子プロセスにも伝わる', () => {
  const script = `
    const later = require('node:child_process').execFileSync(process.execPath, ['-e', 'process.stdout.write(String(Date.now()))'], { encoding: 'utf8' });
    class Own extends Date {}
    console.log(JSON.stringify({
      now: Date.now(), created: new Date().getTime(), called: Date.parse(Date()), child: Number(later), own: new Own().getTime(), formatted: new Intl.DateTimeFormat('sv-SE', { timeZone: 'UTC' }).format(), // clock-check: skip
      fixed: new Date('2026-12-25T00:00:00Z').toISOString(), copy: new Date(new Date(5)).getTime(), date: new Date() instanceof Date && new Date().constructor === Date && new Own() instanceof Own,
    }));`;
  const DAY = 86_400_000, started = Date.now();
  const out = JSON.parse(execFileSync(process.execPath, ['-e', script], { encoding: 'utf8', env: { ...process.env, CTX_CLOCK_SHIFT_MS: String(started + 400 * DAY - realNow()), NODE_OPTIONS: `--import=${pathToFileURL(join(root, 'scripts/clock/shift.mjs')).href}` } }));
  for (const key of ['now', 'created', 'called', 'child', 'own']) {
    expect(out[key], key).toBeGreaterThanOrEqual(started + 400 * DAY - 1_000);
    expect(out[key], key).toBeLessThan(started + 401 * DAY);
  }
  expect([new Date(started + 400 * DAY), new Date(started + 401 * DAY)].map(d => d.toISOString().split('T', 1)[0])).toContain(out.formatted); // clock-check: skip
  expect(out).toMatchObject({ fixed: '2026-12-25T00:00:00.000Z', copy: 5, date: true });
});
/** 時計を進めて動かしているときも、本物の今を返す。 */
const realNow = () => Date.now() - Number(process.env.CTX_CLOCK_SHIFT_MS ?? 0);

test('確かめる日時は、どれも今より後で、名前か、タイムゾーン付きの日時で指定する', () => {
  const at = (name: string, now: string) => label(parseMoment(name, Date.parse(now)));
  const now = '2026-12-25T05:45:00Z';
  expect(Object.fromEntries(Object.keys(moments).map(name => [name, at(name, now)]))).toEqual({
    'next-week': '2027-01-01 14:45', 'next-month': '2027-01-24 14:45', 'jst-morning': '2026-12-26 00:30', 'month-end': '2026-12-31 12:00', 'new-year-night': '2027-01-01 00:30', 'new-year': '2027-01-01 04:30', 'leap-day': '2028-02-29 12:00',
  });
  // 日本時間では翌日・翌月・翌年になっている時刻でも、日本時間で数える。
  expect(at('jst-morning', '2026-12-31T16:00:00Z')).toBe('2027-01-02 00:30');
  expect(at('new-year', '2026-12-31T16:00:00Z')).toBe('2028-01-01 04:30');
  expect(at('month-end', '2027-01-31T04:00:00Z')).toBe('2027-02-28 12:00');
  expect(at('leap-day', '2028-02-29T04:00:00Z')).toBe('2032-02-29 12:00');
  expect(parseMoment('2027-01-01T00:30+09:00', 0)).toBe(Date.parse('2026-12-31T15:30:00Z'));
  for (const bad of ['2027-01-01', '2027-01-01T00:30', '来週', 'constructor', '2027-13-01T00:30+09:00']) expect(() => parseMoment(bad, 0), bad).toThrow('日時は');
});

test('どの日から落ちるかを、同じ時刻のまま探す', async () => {
  const now = Date.parse('2026-12-25T05:45:00Z'), target = Date.parse('2027-03-31T00:30:00+09:00');
  const from = (date: string) => async (at: number) => at >= Date.parse(date);
  const found = await firstFailure(now, target, from('2026-12-30T00:00:00+09:00'));
  expect(found).toMatchObject({ kind: 'date' });
  expect(label((found as { at: number }).at)).toBe('2026-12-30 00:30');
  expect(await firstFailure(now, target, async () => true)).toEqual({ kind: 'now' });
  expect(await firstFailure(now, target, async () => false)).toEqual({ kind: 'flaky' });
  // 明日から落ちるものは、その日のうちに気づけるように、時刻によるものと分ける。
  for (const to of [target, Date.parse('2026-12-26T00:30:00+09:00')]) {
    const tomorrow = await firstFailure(now, to, from('2026-12-26T00:00:00+09:00'));
    expect(tomorrow).toMatchObject({ kind: 'date' });
    expect(label((tomorrow as { at: number }).at)).toBe('2026-12-26 00:30');
  }
  // 日付によらず、日本時間の朝だけ落ちる。
  const morning = await firstFailure(now, target, async at => new Date(at + 9 * 3_600_000).getUTCHours() < 9);
  expect(morning).toMatchObject({ kind: 'time' });
  expect(label((morning as { at: number }).at)).toBe('2026-12-25 00:30');
});

test('結果は、落ちたもの・外したもの・動かなかったもの・テストの外のエラーに分けて報告する', () => {
  const json = { testResults: [
    { name: '/repo/a.test.ts', status: 'failed', assertionResults: [{ fullName: ' 通る', status: 'passed' }, { fullName: '落ちる', status: 'failed', failureMessages: ['\u001b[31mError: 違う\u001b[39m\n  at a'] }, { fullName: '食い違う', status: 'failed', failureMessages: [] }, { fullName: '道具がない', status: 'pending' }] },
    { name: '/repo/b.test.ts', status: 'failed', message: '読み込めない', assertionResults: [] },
  ] };
  const results = readResults(json, path => path.replace('/repo/', ''));
  const list = ['食い違う', '道具がない', '通る'].map(test => ({ file: 'a.test.ts', test, reason: '例' }));
  const r = judge(results, list, ['Error: 後から落ちた']);
  expect(r).toMatchObject({ ran: 4, notRun: 1, ok: false });
  expect([r.failed, r.skipped].map(x => x.map(t => t.name))).toEqual([['落ちる', '（ファイルの読み込み・後始末）'], ['食い違う']]);
  // 飛ばしたテストは、通ったことにしない。
  expect(r.passing.map(e => e.test)).toEqual(['通る']);
  const text = resultReport('年明け', r);
  for (const line of ['### ✗ 年明け', '動かした4件のうち2件が落ちました。', '動かさなかったもの: 1件', '- `a.test.ts`「落ちる」\n  - Error: 違う\n', '- Error: 後から落ちた']) expect(text).toContain(line);
  // 外したものしか落ちていなくても、テストの外のエラーがあれば失敗にする。
  const only = results.filter(t => t.name === '食い違う');
  expect([judge(only, list).ok, judge(only, list, ['Error: 後から落ちた']).ok]).toEqual([true, false]);
  // どの落ち方でも、名前と文が出る。
  const at = Date.parse('2026-12-30T00:30:00+09:00');
  expect([{ kind: 'now' as const }, { kind: 'flaky' as const }, { kind: 'time' as const, at }, { kind: 'date' as const, at }, undefined].map(f => sinceLine(r.failed[0]!, f))).toEqual([
    '今の日時でも落ちます', 'もう一度動かすと通りました（日付によらず、ときどき落ちます）', 'この時刻なら、日付を進めなくても落ちます（2026-12-30 00:30 など）', '2026-12-30 00:30 から落ちます', '落ち始めの日は調べていません',
  ].map(since => `- **${since}**: \`a.test.ts\`「落ちる」`));
});

test('週に1回の確かめは、一覧の日時をすべて回す', () => {
  const workflow = parse(source('.github/workflows/clock.yml'));
  expect(workflow.jobs.clock.strategy.matrix.moment).toEqual(Object.keys(moments));
});

/** テストのコードに書いた名前。describeの中なら前に見出しが付くので末尾で比べ、test.eachの%sなどには値が入る。 */
const titles = (text: string) => [...text.matchAll(/^\s*(?:test|it)\b.*?\(\s*(['"`])(.*?)\1\s*,/gm)]
  .map(m => new RegExp(`(?:^| )${m[2]!.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/%[a-z]/g, '.*')}$`));
test('外す一覧のテストは実在し、理由がある', () => {
  for (const e of excluded) {
    expect(existsSync(join(root, e.file)), e.file).toBe(true);
    if (e.test) expect(titles(source(e.file)).some(t => t.test(e.test!)), `${e.file}に「${e.test}」があること`).toBe(true);
    expect(e.reason.trim().length, `${e.file}の理由`).toBeGreaterThan(9);
  }
  expect(new Set(excluded.map(e => `${e.file}\n${e.test ?? ''}`)).size).toBe(excluded.length);
  // ファイルごと外したものに、テストごとの行を重ねない。
  const whole = new Set(excluded.filter(e => !e.test).map(e => e.file));
  expect(excluded.filter(e => e.test && whole.has(e.file))).toEqual([]);
});

/** テストのコード（packagesの各testフォルダーと、更新の手順のテスト）。 */
function testFiles(): string[] {
  return [...readdirSync(join(root, 'packages')).map(pkg => join('packages', pkg, 'test')), 'scripts/deploy/test'].flatMap(dir =>
    existsSync(join(root, dir)) ? readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' }).filter(f => /\.m?ts$|\.mjs$/.test(f)).map(f => join(dir, f)) : []);
}
const skipMark = '// clock-check: skip';
/** 「今日」をtodayIn以外で作っている書き方。日本時間の0〜9時に1日ずれたり、作り方がファイルごとに分かれたりする。 */
const ownToday = [
  /\.to(?:ISOString|JSON)\(\)\s*\.(?:slice|substring|substr)\(0,\s*10\)/,
  /\.to(?:ISOString|JSON)\(\)\s*\.(?:split\((['"])T\1|replace\(\/T)/,
  /DateTimeFormat\([^\n]*\)\s*\.format\((?:new Date\(\)|Date\.now\(\))?\)/,
  /new Date\(\)\s*\.toLocaleDateString\(/,
];
const findOwnToday = (text: string) => text.split('\n').flatMap((line, i) => !line.includes(skipMark) && ownToday.some(p => p.test(line)) ? [i + 1] : []);
test('テストの「今日」は、設定のタイムゾーンで数えるtodayInで作る', () => {
  expect(findOwnToday(['const a = new Date().toISOString().slice(0, 10);', "const b = new Date().toISOString().split('T')[0];", "new Intl.DateTimeFormat('sv-SE', { timeZone: tz }).format(new Date())", // clock-check: skip
    'const c = todayIn(config);', 'const d = new Date().toISOString();'].join('\n'))).toEqual([1, 2, 3]);
  const found = testFiles().flatMap(file => findOwnToday(source(file)).map(line => `${file}:${line}`));
  expect(found, `「今日」は item-schedules.ts の todayIn(config) と addDays で作ってください（意図した書き方の行は、行末に ${skipMark}）`).toEqual([]);
});
