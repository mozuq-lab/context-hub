// 時計を進めて動かすテストから外すもの。時計だけを進めると必ず食い違い、日付の不具合ではないものだけを、理由を添えて足す。
// testを省くとファイルごと外す（動かさない）。testを書いたものは動かすが、落ちても数えない（すべて通れば、外さなくてよくなった印として示す）。
// 一覧のテストが実在することと、理由があることは packages/core/test/clock.test.ts が確かめる。
const fresh = '作ったばかりのファイルやフォルダー（更新時刻は本物の時計）を「新しい」と見分けることを確かめるため、時計だけを進めると古いものに見える';
const backup = '作ったばかりのバックアップの更新時刻（本物の時計）から復元点の日付を求めるため、時計だけを進めると何日も前の復元点に見える';
export const excluded = [
  { file: 'packages/core/test/backup-check.test.ts', test: 'バックアップを展開して確かめ、復元できた結果を記録してHOMEとdoctorに復元点を示す', reason: backup },
  { file: 'packages/core/test/backup-check.test.ts', test: '暗号化したバックアップを秘密鍵で復号して確かめ、HOMEに暗号化したバックアップとして示す', reason: backup },
  { file: 'packages/core/test/cli.test.ts', test: 'CLIでバックアップを確かめると結果を記録し、復元できないときは失敗で終わる', reason: backup },
  { file: 'packages/core/test/backup-check.test.ts', test: '展開先は確認のたびに片付け、途中で止まった古い展開先も片付ける。--keepで残したものは消さない', reason: fresh },
  { file: 'packages/core/test/backup-template.test.ts', test: '暗号化の途中で止められても平文を残さず、前回の残りの平文も片付ける', reason: fresh },
  { file: 'packages/core/test/intake.test.ts', test: '若いファイルと一時ファイルを保留し競合コピーを受付から除外する', reason: fresh },
  { file: 'packages/core/test/intake-archive.test.ts', test: 'アプリが読む件数の見通しは、アプリと同じ規則で数え、上限に近いときだけHOMEに出す', reason: '最近増えたファイルの数を更新時刻（本物の時計）で数えるため、時計だけを進めると最近のファイルがなくなる' },
  { file: 'packages/core/test/locking.test.ts', test: 'Vault単位の単一Writer 所有者の記録を書く前に止まったロックは、時間が経てば明示解除できる（空の記録 false）', reason: fresh },
  { file: 'packages/core/test/locking.test.ts', test: 'Vault単位の単一Writer 所有者の記録を書く前に止まったロックは、時間が経てば明示解除できる（空の記録 true）', reason: fresh },
];
