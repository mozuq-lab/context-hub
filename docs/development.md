# 開発と検証

Node 24とnpm workspacesを使います。coreはTypeScript ESM、検証はVitestです。

更新ツールは`scripts/deploy/`のESMで実装し、Vitestは同ディレクトリのテストも実行します。テストは一時Git repo・架空Vault・子プロセス境界のfakeを使用し、実サービスへ接続しません。`plan`が準備する候補にはworktreeが含まれず、通常の`npm test`・CI・候補検証はいずれも並列数2で全テストを検証します。開発用checkoutを本番から直接参照している場合、そこでのbuildも運用に影響します。[共通更新コマンド](deployment.md)で分離し、機能開発の検証には別のworktreeを使ってください。

```sh
npm ci
npm run check
npm test
npm run build
npm run demo
npm audit
npm audit --omit=dev
```

checkはビルドと型検査、testのpretestもビルドを行います。テストは一時VaultとMockLlmを使い、実モデルや実設定を使いません。demoは`.demo/`、sampleは`sample-vault/`を扱います。`npm run sample`は追跡している架空サンプルを生成するため、差分とハッシュの整合を確認してください。

## 変更の進め方

- 不具合や振る舞いの変更は、先にその挙動のテストを失敗させて確認する。
- coreの外部接続はアダプターに隔離し、既存の原文・出典・承認・競合保護を維持する。
- ドキュメントだけの変更では、実装をなぞるテストを作らず、リンク、設定、掲載コマンドをサンプルで確認する。
- 依存更新は本体と開発用を分けて監査し、lockfileと全テストを確認する。
- テストのCLI入力は一時ディレクトリのファイルを明示し、個人設定の既定パスへフォールバックさせない。

## 文書のリンクとCLIの書き方の突き合わせ

`packages/core/test/docs-links.test.ts`は、README・CONTRIBUTING・SECURITY・`docs/`・`examples/`のMarkdownについて、相対リンクの先のファイルがあること、`#見出し`へのリンクがGitHubと同じ規則で作ったアンカー（小文字にし、文字・数字・空白・`_`・`-`以外を除き、空白を`-`にする。同じ名前の見出しは`-1`・`-2`）に実在することを確かめます。コードブロックの`node packages/core/dist/cli.js …`の行（行末の`\`で続く行をつなぐ）と文中の`` `ctx …` ``は、コマンド・サブコマンド・オプションが`createProgram()`の定義にあるかを確かめます。`<project-id>`のような置き換える値は確かめません。見出しの名前を変えた・節を移した・オプション名を変えたときに失敗し、「ファイル:行」と近い見出しの候補を示します。移行の説明などで意図して古い書き方を残す行は、行末に`<!-- docs-check: skip -->`を書くと除けます。

## 規則を性質で確かめるテスト

`packages/core/test/properties/`は、[fast-check](https://fast-check.dev/)で入力を作り、例を1つずつ書くテストでは届かない組み合わせで規則の性質を確かめます。入力は`arbitraries.ts`の生成器で、日本語のメモらしい文字（かな・漢字・全角の英数字・絵文字・結合文字）に、壊れやすい文字（CR・LF・タブ・全角空白・制御文字・行区切り・YAMLとMarkdownの記号・コードブロック）を混ぜます。確かめている性質は、別名・キーワード・やらないこと・短いひとこと・タグとリンクの名前の正規化が冪等であること、定義の正規化がschemaを通るか決まった文で断ること、`project.md`の書き戻しが値を読み直せる形で書き、ほかの行・コメント・本文と改行コードを変えないこと、frontmatterの分け方と1行の置き換えが元に戻せること、伏せ字が冪等で既知の形式の鍵を残さないこと、一覧の行に埋め込む文が1行で記号を無効にしてあること、タグとリンクがコードブロックとインラインコードの中を拾わないことです。

`npm test`に含まれ、1性質あたり既定で200件を試します。`CTX_PROPERTY_RUNS=5000 npx vitest run packages/core/test/properties`のように件数を増やせます（時間の上限も件数に合わせて延びます）。失敗すると fast-check が`seed`・`path`と最小の反例を示すので、`fc.assert(..., { seed, path })`で同じ反例を再現し、直したら反例を例のテストにも足してください。生成器の作り方による誤検知（本体の規則では起きない入力）は、本体を変えずに生成器のほうで除きます。

## 書き込みの途中で止めるテスト

`packages/core/test/interruptions/`は、処理が書き込みの途中で止まっても、もう一度動かせば止めなかったときと同じVaultになることを、書き込みの切れ目ごとに確かめます。

- `intake-1.test.ts`・`intake-2.test.ts`: 受付の登録表の全種類の依頼（代表の依頼は`test/intake-scenarios.ts`、ほかの道筋は`intake-suite.ts`）。依頼を2組に分けて並行に回します。
- `cycle.test.ts`: 整理（`organize`）と定期処理（`runCycle`）。整理し終えて記録したメモを、続きで再びモデルに渡さないことも確かめます。
- `killed.test.ts`: 受付を別のプロセスで動かしてSIGKILLで止め、`ctx doctor --unlock`と同じ解除から続けます（代表の3種類）。

止め方は`stop.ts`にあります。`Vault`の書き込み（`write`・`create`・`remove`・`copyFileIn`）を数え、決めた回の手前で一時ファイルを残して止め、その後の書き込みもすべて止めます。止まった直後には、本人の原文と依頼が残っていること、`doctor`が落ちないこと、HOMEの生成が落ちない（知識の採用の途中だけは決まった文で断る）ことを確かめ、続けた後のVaultを比べます。IDと時刻とハッシュは、始める前からある値だけを残し、新しい値は札に置き換えて比べます。

`npm test`では、処理ごとに中ほどと末尾の切れ目だけを試します。すべてを試すには`CTX_INTERRUPTIONS=all npx vitest run packages/core/test/interruptions`を使います（CIでは`interruptions`ジョブがこれを回し、`check`ジョブからは除いています）。依頼の種類を登録表に足したら、`test/intake-scenarios.ts`に代表の依頼を1つ足してください。足りないと、このテストと受領記録のテストが失敗します。続きから処理した結果が違ったときは、比べ方をゆるめる前に、再送（`deduped`）の道筋で作り直しが抜けていないかを確かめてください。

## 前の版のVaultを新しい版で動かすテスト

`npm run upgrade-check`は、前の版で作った見本のVaultを、今の作業ツリーの版で動かし、更新で記録が失われないことを確かめます（CIでは`upgrade`ジョブ。手元では1分ほど）。前の版は2つで、決めた古い版（`scripts/upgrade-check.mjs`の`BASELINE`）と、`origin/main`との分岐元です（`main`そのものの上では、取り込む前の版）。`-- --from <commit>`でほかの版からも試せ、`--keep`で作業フォルダーを残せます。

- 前の版は`git worktree`で一時フォルダーに取り出して別にビルドし、別のプロセスで動かします。見本（`scripts/upgrade/sample.mjs`）は架空の依頼を受付ファイルとして置いてcycleに受け付けさせるだけで、その版の`intake-features.json`にある種類だけを使います。モデルは`MockLlm`だけです。
- 最後に、受け付けていない依頼を`Input/`に残したまま、新しい版の`doctor`・`cycle`・`doctor`・`cycle`を動かします。
- 確かめること: 前からある原文・本人の記録・受領記録・定義が1バイトも変わらない／片付いていない項目と項目の印が1件も減らず、更新の前に届いた依頼も受け付ける／項目一覧に出ない記録（節目・数字・目標など）の名前が、載っていた生成物に残る／`doctor`に新しい指摘が出ない／続けて2回目の`cycle`を動かしても何も書き換わらない（生成した時刻を除く）。
- 生成物の行の違いは、失敗にせず実行サマリーに参考として出します。

比べ方は`scripts/upgrade/compare.mjs`にあります。作り直してよい生成物を足したら`generated`に、版をまたいで意図して変えたものは`intended`に理由とPRを添えて足してください（理由のない行は失敗します）。失敗したときは、除外に足す前に、前の版の記録を読めなくなっていないかを確かめてください。項目の印や記録の種類を足したら、`sample.mjs`にも代表の依頼を足します（その種類のない前の版では自動で飛ばします）。`BASELINE`は、使っている端末がそれより古い版から更新することがなくなったら新しくします。

## 時計を進めて動かすテスト

期日・定例・見直す日のように「今日」で変わる機能のテストは、コードを変えていないのに、ある日から落ちることがあります。`npm run test:clock -- 2027-01-01T00:30+09:00`は、時計をその日時に合わせて全テストを動かし、落ちたテストの名前と、どの日から落ちるか（または、日付によらずその時刻に落ちるか）を示します（落ち始めの日を探すのは10件・10分までです）。日時の代わりに`next-week`（1週間後）・`next-month`（1か月後）・`jst-morning`（日本時間の朝。UTCではまだ前の日）・`month-end`（月末）・`new-year`（年明け）・`leap-day`（うるう日）を指定でき、後ろにテストのファイルを並べるとそのファイルだけを動かします。

`時計を進めたテスト`のワークフロー（`.github/workflows/clock.yml`）が、週に1回と手動で、この6つの日時をそれぞれのジョブで回します。PRは止めません。落ちたときは、実行サマリーの日付までに直してください（`npm run deploy -- plan`も全テストを回すため、その日を過ぎると更新も止まります）。

- 時計は、Nodeの起動時に読む`scripts/clock/shift.mjs`が`Date`の「今」だけをずらします。環境変数で渡すので、テストが起動するCLIにも伝わります。ファイルの更新時刻は本物の時計のままです。製品のコードには手を入れません。
- 時計だけを進めると必ず食い違うテスト（ファイルの更新時刻と今の時刻を比べるものなど）は、`scripts/clock/excluded.mjs`に理由を添えて外します。日付の決め打ちで落ちるテストは、外さずに直してください。
- テストで「今日」が要るときは、`packages/core/src/item-schedules.ts`の`todayIn(config.timezone)`と`addDays`で作ります。`new Date().toISOString().slice(0, 10)`はUTCの日付なので、日本時間の0〜9時に1日ずれます。`packages/core/test/clock.test.ts`が、1行で書いたこの形を見つけて失敗します（いったん変数に入れた形は見つけられません）。

## 本体とアプリで同じ規則の突き合わせ

アプリは本体の規則の一部（定例の次の回・期日の回と区分・期日が重なる日・文字数の数え方など）をDartで書き直しています。`scripts/export-rule-cases.mjs`は、規則ごとの入力と本体の関数が返した答えを`packages/core/test/fixtures/rule-cases.json`に書き出します（月末・閏年・曜日の境目は自動で並べ、日付とタイムゾーンは入力に固定します）。`packages/core/test/rule-cases.test.ts`はこのファイルが今の本体の答えと同じかを確かめるので、規則を変えたら`npm run build && node scripts/export-rule-cases.mjs`で書き直し、差分を確かめてください。アプリは固定参照の本体のこのファイルを読み、`test/rule_cases_test.dart`でDartの同じ役目の関数に同じ入力を渡して一致を確かめます。`client-contract`ジョブはアプリのDartテストを本体のPRの版で走らせるため、本体だけ規則を変えるとそこで分かります。アプリに対応する関数がない規則は、失敗にせず「アプリにない規則」として一覧に出します。

## SDKの追加検査

OpenClawホストを導入した環境では、そのインストールディレクトリを指定します。ホストコードは実行せず、公開型と互換宣言・検証済み版を確認します。

```sh
npm run check:sdk --workspace=@context-hub/openclaw-plugin -- "<OpenClawパッケージの絶対パス>"
```

検証済み版は`packages/openclaw-plugin/scripts/plugin-api-range.mjs`で管理します。未登録版では、導入版のdocsと型を確認し、実際に検査してから追加します。package.jsonの互換範囲を単一の版へ固定しません。

OpenClaw 2026.12.13では導入版の公開型とpluginの互換性を確認しています。更新ツールの対応版は別に `scripts/deploy/services.mjs` の `serviceVersions` で管理します。版を追加するときはCLIの版表示、automationの読み取りと操作、Gatewayの状態確認、pluginの登録確認を導入版と照合してください。サービスの停止・再開は一時Vaultとfakeで検証し、実機での切り替えは含みません。

## CIと公開物

GitHub ActionsはNode 24でcheck/test/build/demoと監査を行います。キーや個人設定は不要です。

`client-contract`ジョブは[Flutterクライアント](https://github.com/mozuq-lab/context-hub-flutter-client)の既定ブランチを取得し、固定submoduleの代わりにこのcommitを置いて、fixtureの形式比較とDartテスト（クライアントが保存した依頼を本体で受理する検査を含む）を実行します。fixtureの形式比較は、HOME.mdなど本体の出力を変えるPRでは意図した変更でも必ず差分になり、merge前にはクライアント側で直せません。そのため差分はジョブの失敗にせず、警告と実行サマリーに示します（Dartテストからは`test/fixture_drift_test.dart`を除きます）。Dartの読取テストはコミット済みのfixtureを使うため、警告はDart側の読取の更新が必要になる合図でもあります。差分が出た場合は意図した変更かを確認し、merge後にクライアントのsubmoduleを更新してfixtureの再生成と読取の更新を行います。fixtureの生成スクリプト自体が本体で失敗した場合は、形式差分ではなくジョブの失敗にします。Dartテストが失敗した場合は、クライアントの読取・書込との互換性が壊れている可能性があります。同じジョブを、公開中の版のアプリ（`ci.yml`の`matrix.client`のタグ）でも動かします。端末のアプリを更新しないままMac miniの本体だけを更新したときに、読取・書込が壊れないかの参考です（fixtureの比較はしません）。アプリを公開したら、このタグを新しくします。このジョブは`continue-on-error`で、失敗しても本体のPRは止めません。ホストのSDK検査と実機のDiscord・同期・モデル接続はCIとは別に確認します。

公開するソースと例には架空のIDを使います。実Vault、個人設定、依存ディレクトリ、生成デモ、ログ、バックアップ、個人の運用記録をコミットしません。初期公開ではライセンス、著作権表示、公開先、コミットの名前とメールも確認します。
