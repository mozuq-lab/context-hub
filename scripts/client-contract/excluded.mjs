// 公開中のアプリのテストのうち、本体との互換とは関係なく落ちると分かっているもの。
// 公開済みの版のテストは書き換えられないので、版ごとに理由を書いて外す。次の版を公開すると、その版の名前がここにないため自然に効かなくなる
// （使い終わった版の行は消してよい）。既定ブランチのテストは外さず、アプリ側で直す。
export const excluded = [
  {
    client: 'v0.7.0',
    test: '読み除く記録の分だけ、メモ1件あたりの読取件数が減る',
    reason: 'メモの件数によらない一覧が本体に増えるだけで上限を超える測り方だった。次の版で、メモが増えた分だけを測る形に直した。',
  },
];

/** その版で外すもの。 */
export const excludedFor = client => excluded.filter(e => e.client === client);

/** `flutter test --name`に渡す、外すテストだけに当たらない正規表現。外すものがなければundefined。 */
export function nameFilter(client) {
  const names = excludedFor(client).map(e => e.test.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return names.length ? `^(?!(?:${names.join('|')})$)` : undefined;
}
