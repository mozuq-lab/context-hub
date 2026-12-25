// 時計を進めて動かした結果の読み方と、報告の文。scripts/test-clock.mjsが使い、packages/core/test/clock.test.tsが確かめる。
import { label } from './moments.mjs';

/** vitestのJSONの結果を、テストごとの { file, name, status, message } に並べる。relativeはファイルの絶対パスをリポジトリからのパスにする。 */
export function readResults(json, relative) {
  return json.testResults.flatMap(suite => {
    const file = relative(suite.name).replaceAll('\\', '/');
    // 読み込みや後始末で落ちたファイルは、落ちたテストが1件も並ばない。
    const outside = suite.status === 'failed' && !suite.assertionResults.some(t => t.status === 'failed') ? [{ file, name: '（ファイルの読み込み・後始末）', status: 'failed', message: suite.message ?? '' }] : [];
    return [...outside, ...suite.assertionResults.map(t => ({ file, name: t.fullName.trim(), status: t.status, message: t.failureMessages?.[0] ?? '' }))];
  });
}

/** 結果を、落ちたもの・外したもの・外す必要のなくなったもの・動かなかったものに分ける。errorsはテストの外で起きたエラーの文。 */
export function judge(results, excluded, errors = []) {
  const isExcluded = t => excluded.some(e => e.file === t.file && e.test === t.name);
  const ran = results.filter(t => t.status === 'passed' || t.status === 'failed'), failed = ran.filter(t => t.status === 'failed');
  return {
    ran: ran.length, notRun: results.length - ran.length, errors,
    failed: failed.filter(t => !isExcluded(t)), skipped: failed.filter(isExcluded),
    // 環境によって飛ばしたテストは、通ったことにしない。
    passing: excluded.filter(e => e.test && ran.some(t => t.file === e.file && t.name === e.test && t.status === 'passed')),
    ok: !errors.length && !failed.some(t => !isExcluded(t)),
  };
}

const firstLine = text => text.split('\n')[0].replace(/\u001b\[[0-9;]*m/g, '').slice(0, 300);
const bullet = t => `\`${t.file}\`「${t.name}」`;

/** 全テストが終わった時点の報告。落ち始めの日を探す前に出し、探す途中で止まっても名前が残るようにする。 */
export function resultReport(title, r) {
  return [`### ${r.ok ? '✓' : '✗'} ${title}`, '', r.failed.length ? `動かした${r.ran}件のうち${r.failed.length}件が落ちました。` : `動かした${r.ran}件のうち、落ちたものはありません。`,
    ...(r.notRun ? [`この環境では動かさなかったもの: ${r.notRun}件`] : []), '',
    ...r.failed.flatMap(t => [`- ${bullet(t)}`, ...(t.message ? [`  - ${firstLine(t.message)}`] : [])]),
    ...(r.errors.length ? ['', `テストの外で${r.errors.length}件のエラーが起きました:`, ...r.errors.map(e => `- ${firstLine(e)}`)] : []),
    ...(r.skipped.length ? ['', `時計を進めると必ず食い違うため数えなかったもの: ${r.skipped.length}件（理由は scripts/clock/excluded.mjs）`] : []),
    ...(r.passing.length ? ['', '外す一覧にあるのに通ったもの（ほかの日時でも通るなら一覧から消せます）:', ...r.passing.map(e => `- \`${e.file}\`「${e.test}」`)] : []), ''].join('\n');
}

/** どの日時から落ちるかの文（日付は日本時間）。foundがなければ調べていない。 */
export function sinceText(found) {
  switch (found?.kind) {
    case 'now': return '今の日時でも落ちます';
    case 'flaky': return 'もう一度動かすと通りました（日付によらず、ときどき落ちます）';
    case 'time': return `この時刻なら、日付を進めなくても落ちます（${label(found.at)} など）`;
    case 'date': return `${label(found.at)} から落ちます`;
    default: return '落ち始めの日は調べていません';
  }
}
export const sinceLine = (t, found) => `- **${sinceText(found)}**: ${bullet(t)}`;
