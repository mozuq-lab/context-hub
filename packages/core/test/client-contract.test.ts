import { expect, test } from 'vitest';
import { excluded, excludedFor, nameFilter } from '../../../scripts/client-contract/excluded.mjs';
import { latestRelease } from '../../../scripts/client-contract/release.mjs';
import { annotation, brief, contractReport, readDartResults } from '../../../scripts/client-contract/report.mjs';

const lines = (...events: unknown[]) => events.map(e => JSON.stringify(e)).join('\n');
const suite = { type: 'suite', suite: { id: 0, path: '/work/client/test/growth_test.dart' } };
const start = (id: number, name: string) => ({ type: 'testStart', test: { id, name, suiteID: 0 } });
const end = (testID: number, result = 'success', extra = {}) => ({ type: 'testDone', testID, result, hidden: false, skipped: false, ...extra });

test('公開中の版は、下書きと試験版を除いたいちばん新しい版を選ぶ', () => {
  const release = (tag_name: string, extra = {}) => ({ tag_name, draft: false, prerelease: false, ...extra });
  expect(latestRelease([release('v0.9.0'), release('v0.10.0'), release('v0.2.11')])).toBe('v0.10.0');
  expect(latestRelease([release('v1.0.0', { draft: true }), release('v0.9.0', { prerelease: true }), release('v0.8.0-rc.1'), release('v0.7.0'), release('nightly')])).toBe('v0.7.0');
  expect(latestRelease([])).toBeUndefined();
  expect(latestRelease({ message: 'Not Found' })).toBeUndefined();
});

test('分かっている失敗は、その版のそのテストだけを外す', () => {
  for (const e of excluded) {
    expect(e.reason.length).toBeGreaterThan(10);
    const filter = new RegExp(nameFilter(e.client)!);
    expect(filter.test(e.test)).toBe(false);
    expect(filter.test(`${e.test}（別のテスト）`)).toBe(true);
    expect(filter.test('アプリが読まない記録を除いても、画面に出る内容は変わらない')).toBe(true);
  }
  expect(nameFilter('')).toBeUndefined();
  expect(nameFilter('v99.0.0')).toBeUndefined();
});

test('落ちたテストの名前・ファイル・理由と、テストからの知らせをまとめる', () => {
  const result = readDartResults(lines(suite, start(1, 'loading'), end(1, 'success', { hidden: true }), start(2, '通る'), end(2), start(3, '飛ばす'), end(3, 'success', { skipped: true }),
    start(4, '依頼を本体が受理する'), { type: 'error', testID: 4, error: 'Expected: <0>\n  Actual: <1>\n\n`x` <b>' }, end(4, 'failure'),
    start(5, '一覧'), { type: 'print', testID: 5, message: 'ほかの出力\n知らせ: 一覧が増えています' }, end(5), { type: 'done', success: false }) + '\n{"途中', '/work/client');
  expect(result).toEqual({ ran: 3, finished: true, success: false, notes: ['一覧が増えています'], failed: [{ file: 'test/growth_test.dart', name: '依頼を本体が受理する', message: 'Expected: <0>\n  Actual: <1>\n\n`x` <b>' }] });
  const report = contractReport('公開版 v0.7.0', result, excludedFor('v0.7.0'));
  expect(report).toContain('### ✗ アプリのテスト（公開版 v0.7.0）');
  expect(report).toContain('動かした3件のうち、次の1件が今の本体と合いません。');
  expect(report).toContain("- `test/growth_test.dart`「依頼を本体が受理する」\n  - Expected: &lt;0> / Actual: &lt;1> / 'x' &lt;b>");
  expect(report).toContain('- 一覧が増えています');
  expect(report).toContain('動かさなかったもの');
});

test('読み込みで落ちたファイルと、途中で切れた結果を、通ったことにしない', () => {
  const loading = readDartResults(lines(suite, start(1, 'loading test/growth_test.dart'), { type: 'error', testID: 1, error: 'Compilation failed' }, end(1, 'error', { hidden: true }), { type: 'done', success: false }), '/work/client');
  expect(loading.failed).toHaveLength(1);
  expect(contractReport('既定ブランチ', loading)).toContain('Compilation failed');
  for (const text of ['', lines(suite, start(1, '通る'), end(1))]) {
    const report = contractReport('既定ブランチ', readDartResults(text, '/work/client'));
    expect(report).toContain('✗');
    expect(report).toContain('最後まで読めませんでした');
  }
  expect(contractReport('既定ブランチ', readDartResults(lines(suite, start(1, '通る'), end(1), { type: 'done', success: true }), '/work/client'))).toContain('### ✓');
});

test('1件も動かない・終わった後に落ちた・全体が失敗した結果を、通ったことにしない', () => {
  const report = (...events: unknown[]) => contractReport('既定ブランチ', readDartResults(lines(suite, ...events), '/work/client'));
  expect(report({ type: 'done', success: false })).toContain('### ✗');
  expect(report({ type: 'done', success: true })).toContain('1件も動きませんでした');
  const late = report(start(1, '後で落ちる'), end(1), { type: 'error', testID: 1, error: 'Bad state: 後から' }, start(2, '通る'), end(2), { type: 'done', success: false });
  expect(late).toContain('次の1件が今の本体と合いません');
  expect(late).toContain('「後で落ちる」\n  - Bad state: 後から');
  expect(report(start(1, '通る'), end(1), { type: 'done', success: false })).toContain('落ちたテストを特定できませんでした');
});

test('本体が断った理由の行と、testWidgetsの理由を、先に示す', () => {
  // 子プロセスで動かした本体のNodeが、捕まえない例外で終わったときの出力。
  const node = ['Expected: <0>', '  Actual: <1>', '', 'file:///w/vendor/context-hub/packages/core/dist/intake-format.js:13', "        throw new Error(`${path}: ${reason}`);", '              ^', '',
    'Error: Input/REQ-1.md: 知らない欄です', '    at parseIntake (file:///w/vendor/context-hub/packages/core/dist/intake-format.js:13:11)', '', 'Node.js v24.1.0'].join('\n');
  expect(brief(node)).toBe('Expected: <0> / Actual: <1> / Error: Input/REQ-1.md: 知らない欄です');
  expect(brief('Expected: <1>\n  Actual: <2>\n一覧の件数')).toBe('Expected: <1> / Actual: <2> / 一覧の件数');
  const frame = ['══╡ EXCEPTION CAUGHT BY FLUTTER TEST FRAMEWORK ╞═════', 'The following TestFailure was thrown running a test:', 'Expected: <2>', '  Actual: <1>', '一覧の件数', '',
    'When the exception was thrown, this was the stack:', '#4      main.<anonymous closure> (file:///w/test/a_test.dart:5:5)', '', '═════'].join('\n');
  const { failed } = readDartResults(lines(suite, start(1, '画面'), { type: 'print', testID: 1, message: frame }, { type: 'error', testID: 1, error: 'Test failed. See exception logs above.\nThe test description was: 画面' }, end(1, 'error'), { type: 'done', success: false }), '/work/client');
  expect(brief(failed[0]!.message)).toBe('Expected: <2> / Actual: <1> / 一覧の件数');
});

test('注釈は、改行と区切りの文字を決まりどおりに置き換える', () => {
  expect(annotation('error', 'a: b, c', '100%\n次')).toBe('::error title=a%3A b%2C c::100%25%0A次');
});
