import { expect, test } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { parse } from 'yaml';
import { excluded } from '../../../scripts/clock/excluded.mjs';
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
  expect([new Date(started + 400 * DAY), new Date(started + 401 * DAY)].map(d => d.toISOString().split('T', 1)[0])).toContain(out.formatted);
  expect(out).toMatchObject({ fixed: '2026-12-25T00:00:00.000Z', copy: 5, date: true });
});
/** 時計を進めて動かしているときも、本物の今を返す。 */
const realNow = () => Date.now() - Number(process.env.CTX_CLOCK_SHIFT_MS ?? 0);

test('確かめる日時は、どれも今より後で、名前か、タイムゾーン付きの日時で指定する', () => {
  const at = (name: string, now: string) => label(parseMoment(name, Date.parse(now)));
  const now = '2026-12-25T05:45:00Z';
  expect(Object.fromEntries(Object.keys(moments).map(name => [name, at(name, now)]))).toEqual({
    'next-week': '2027-01-01 14:45', 'next-month': '2027-01-24 14:45', 'jst-morning': '2026-12-26 00:30', 'month-end': '2026-12-31 12:00', 'new-year': '2027-01-01 00:30', 'leap-day': '2028-02-29 12:00',
  });
  // 日本時間では翌日・翌月・翌年になっている時刻でも、日本時間で数える。
  expect(at('jst-morning', '2026-12-31T16:00:00Z')).toBe('2027-01-02 00:30');
  expect(at('new-year', '2026-12-31T16:00:00Z')).toBe('2028-01-01 00:30');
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
  // 日付によらず、日本時間の朝だけ落ちる。
  const morning = await firstFailure(now, target, async at => new Date(at + 9 * 3_600_000).getUTCHours() < 9);
  expect(morning).toMatchObject({ kind: 'time' });
  expect(label((morning as { at: number }).at)).toBe('2026-12-26 00:30');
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

/** テストのコード（packagesの各testフォルダー）。 */
function testFiles(): string[] {
  return readdirSync(join(root, 'packages')).flatMap(pkg => {
    const dir = join('packages', pkg, 'test');
    return existsSync(join(root, dir)) ? readdirSync(join(root, dir), { recursive: true, encoding: 'utf8' }).filter(f => f.endsWith('.ts')).map(f => join(dir, f)) : [];
  });
}
const skipMark = '// clock-check: skip';
/** 「今日」をtodayIn以外で作っている書き方。日本時間の0〜9時に1日ずれたり、作り方がファイルごとに分かれたりする。 */
const ownToday = [
  /\.toISOString\(\)\s*\.(?:slice|substring|substr)\(0,\s*10\)/,
  /\.toISOString\(\)\s*\.(?:split\((['"])T\1\)|replace\(\/T)/,
  /DateTimeFormat\([^\n]*\)\s*\.format\((?:new Date\(\)|Date\.now\(\))?\)/,
  /new Date\(\)\s*\.toLocaleDateString\(/,
];
const findOwnToday = (text: string) => text.split('\n').flatMap((line, i) => !line.includes(skipMark) && ownToday.some(p => p.test(line)) ? [i + 1] : []);
test('テストの「今日」は、設定のタイムゾーンで数えるtodayInで作る', () => {
  expect(findOwnToday(['const a = new Date().toISOString().slice(0, 10);', "const b = new Date().toISOString().split('T')[0];", "new Intl.DateTimeFormat('sv-SE', { timeZone: tz }).format(new Date())", // clock-check: skip
    'const c = todayIn(config.timezone);', 'const d = new Date().toISOString();'].join('\n'))).toEqual([1, 2, 3]);
  const found = testFiles().flatMap(file => findOwnToday(source(file)).map(line => `${file}:${line}`));
  expect(found, `「今日」は item-schedules.ts の todayIn(config.timezone) と addDays で作ってください（意図した書き方の行は、行末に ${skipMark}）`).toEqual([]);
});
