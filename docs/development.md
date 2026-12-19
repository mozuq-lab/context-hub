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

`client-contract`ジョブは[Flutterクライアント](https://github.com/mozuq-lab/context-hub-flutter-client)の既定ブランチを取得し、固定submoduleの代わりにこのcommitを置いて、fixtureの形式比較とDartテスト（クライアントが保存した依頼を本体で受理する検査を含む）を実行します。fixtureの形式比較は、HOME.mdなど本体の出力を変えるPRでは意図した変更でも必ず差分になり、merge前にはクライアント側で直せません。そのため差分はジョブの失敗にせず、警告と実行サマリーに示します（Dartテストからは`test/fixture_drift_test.dart`を除きます）。Dartの読取テストはコミット済みのfixtureを使うため、警告はDart側の読取の更新が必要になる合図でもあります。差分が出た場合は意図した変更かを確認し、merge後にクライアントのsubmoduleを更新してfixtureの再生成と読取の更新を行います。fixtureの生成スクリプト自体が本体で失敗した場合は、形式差分ではなくジョブの失敗にします。Dartテストが失敗した場合は、クライアントの読取・書込との互換性が壊れている可能性があります。このジョブは`continue-on-error`で、失敗しても本体のPRは止めません。ホストのSDK検査と実機のDiscord・同期・モデル接続はCIとは別に確認します。

公開するソースと例には架空のIDを使います。実Vault、個人設定、依存ディレクトリ、生成デモ、ログ、バックアップ、個人の運用記録をコミットしません。初期公開ではライセンス、著作権表示、公開先、コミットの名前とメールも確認します。
