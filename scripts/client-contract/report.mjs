// `flutter test --file-reporter json:…`の結果の読み方と、実行サマリーの文。scripts/client-contract-report.mjsが使い、packages/core/test/client-contract.test.tsが確かめる。

/** `testWidgets`の失敗は、errorには「ログを見る」としか入らず、理由は同じテストのprintに出る。 */
const seeLogs = /^Test failed\. See exception logs above\./;
/** そのprintのうち、理由の部分（「The following … was thrown …:」の次から、スタックの前まで）。 */
const thrownReason = text => /The following [^\n]* was thrown[^\n]*:\n([\s\S]*?)(?:\n\s*When the exception was thrown|\n═|$)/.exec(text)?.[1].trim();

/** 行ごとのJSONを、落ちたテストと、テストが「知らせ: 」で始めて出した行と、動いた数に分ける。途中で切れた行は読み飛ばす。 */
export function readDartResults(text, root) {
  const suites = new Map(), tests = new Map(), errors = new Map(), prints = new Map(), bad = new Set(), notes = [];
  let ran = 0, finished = false, success = false;
  for (const line of text.split('\n')) {
    let e;
    try { e = JSON.parse(line); } catch { continue; }
    if (e?.type === 'suite') suites.set(e.suite.id, e.suite.path);
    else if (e?.type === 'testStart') tests.set(e.test.id, e.test);
    else if (e?.type === 'error') {
      // 終わった後に落ちたテストは、testDoneでは成功になっている。
      bad.add(e.testID);
      errors.set(e.testID, [...(errors.get(e.testID) ?? []), String(e.error)]);
    } else if (e?.type === 'print') {
      const message = String(e.message);
      prints.set(e.testID, [...(prints.get(e.testID) ?? []), message]);
      notes.push(...message.split('\n').filter(m => m.startsWith('知らせ: ')).map(m => m.slice('知らせ: '.length)));
    } else if (e?.type === 'done') { finished = true; success = e.success === true; }
    else if (e?.type === 'testDone') {
      // 読み込みや後始末（hidden）は、落ちたときだけ数える。
      if (!e.hidden && !e.skipped) ran++;
      if (e.result !== 'success') bad.add(e.testID);
    }
  }
  const failed = [...bad].map(id => {
    const test = tests.get(id), path = suites.get(test?.suiteID) ?? '';
    const reasons = (errors.get(id) ?? []).map(m => seeLogs.test(m) ? thrownReason((prints.get(id) ?? []).join('\n')) ?? m : m);
    return { file: path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path, name: test?.name ?? '（名前不明）', message: [...new Set(reasons)].join('\n') };
  });
  return { ran, finished, success, failed, notes: [...new Set(notes)] };
}

/** 本体を呼んだテストの理由には、Nodeの例外（場所・ソースの行・^・Error: 理由・スタック）がそのまま入る。理由の行だけを残す。 */
const nodeNoise = /^(\^+|at .+|file:\/\/\S+|node:\S+|Node\.js v\S+|[{}\]]+,?)$/;
const nodeReason = /^(?:Uncaught )?(?:\w*Error|\w*Exception)\b(?: \[\w+\])?:/;
/** 落ちた理由を1行にまとめる。先頭の数行に、本体が断った理由（Error: …）の行があれば必ず添える。 */
export const brief = message => {
  const lines = message.replace(/\u001b\[[0-9;]*m/g, '').split('\n').map(l => l.trim()).filter(l => l && !nodeNoise.test(l));
  const at = lines.findIndex(l => nodeReason.test(l));
  // 理由の前にあるソースの行は飛ばし、期待と結果（先頭の2行）に続けて理由を示す。
  const shown = at < 2 ? lines.slice(0, 4) : [...lines.slice(0, 2), ...lines.slice(at, at + 2)];
  return shown.join(' / ').slice(0, 400);
};
/** サマリーのMarkdownを崩す文字を置き換える。 */
const cell = text => brief(text).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('`', "'").replaceAll('|', '\\|');

/** 実行サマリーの文。labelは「既定ブランチ」か「公開版 v0.7.0」。 */
export function contractReport(label, result, excluded = []) {
  const { ran, failed, finished, success, notes } = result, passed = finished && success && ran > 0 && !failed.length;
  const lead = passed ? `動かした${ran}件は、すべて今の本体で通りました。`
    : failed.length ? `動かした${ran}件のうち、次の${failed.length}件が今の本体と合いません。`
    : !finished ? 'テストの結果を最後まで読めませんでした。ジョブのログを確かめてください。'
    : ran === 0 ? 'テストが1件も動きませんでした。ジョブのログを確かめてください。'
    : '落ちたテストを特定できませんでしたが、全体は失敗しています。ジョブのログを確かめてください。';
  return [`### ${passed ? '✓' : '✗'} アプリのテスト（${label}）`, '', lead, '',
    ...failed.flatMap(t => [`- \`${t.file}\`「${cell(t.name)}」`, ...(t.message ? [`  - ${cell(t.message)}`] : [])]),
    ...(failed.length && !finished ? ['', '結果を最後まで読めなかったので、ほかにもあるかもしれません。'] : []),
    ...(notes.length ? ['', '知らせ（失敗ではありません）:', ...notes.map(n => `- ${cell(n)}`)] : []),
    ...(excluded.length ? ['', '互換とは関係なく落ちると分かっているため、動かさなかったもの:', ...excluded.map(e => `- 「${e.test}」: ${e.reason}`)] : []), ''].join('\n');
}

/** GitHubの注釈の1行（改行などを決まりどおりに置き換える）。 */
export function annotation(level, title, message) {
  const data = s => s.replaceAll('%', '%25').replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  return `::${level} title=${data(title).replaceAll(':', '%3A').replaceAll(',', '%2C')}::${data(message)}`;
}
