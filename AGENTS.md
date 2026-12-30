# ContextHubの開発規約

このリポジトリはContextHubのソースと架空サンプルを配布します。利用者の実Vault・認証情報・個人設定・会話履歴を置かないでください。

- TypeScript ESM、Node 24、npm workspaces、Vitestを使います。
- 開発前にREADMEとdocs/development.mdを読み、git statusを確認します。
- 原文は不変です。IDとパスはコードが決め、生成物は出典・日時・未検証表示を保持します。
- Vault書き込みは共通のパス検証・耐久書き込み・ロックを使います。人の承認をAIの出力で代用しません。
- テストとデモには一時Vault、架空サンプル、MockLlmを使います。実Vault・Gateway・実モデルに接続しません。
- 識別子とコード以外の報告・文書・コメントは日本語で書きます。
- 修正時は該当テストを先に失敗させ、実装後に全テストを確認します。文書だけの変更には実装をなぞるテストを追加しません。
- テストの「今日」は`todayIn(config)`（`packages/core/src/day-rule.ts`）と`addDays`（`packages/core/src/item-schedules.ts`）で作り、先の日付で落ちる決め打ちを書きません。日付で変わるテストを足したら`npm run test:clock -- new-year <テストのファイル>`でも確かめます（[時計を進めて動かすテスト](docs/development.md#時計を進めて動かすテスト)）。
- 「どの日か」（今日・期日・記録した日）は、`packages/core/src/day-rule.ts`の`todayIn`・`localDate`で決めます（1日の区切りは既定で午前4時）。暦の日付（`calendarDate`）は、原文とログのファイル名と、先の日付を断る・書いた日と同じかの確かめにだけ使います。
- 既存の認証・サービス・自動化・実Vaultを変える操作は、利用者の具体的な依頼に基づいて行います。設定例を実設定へ自動適用しません。
- CIと導入例へ個人のID・絶対パス・トークンを埋め込みません。公開前に履歴と著者情報を含む公開対象を確認します。
- CLIのコマンドは`packages/core/src/commands/`の群ごとのファイルに足し、`ctx --help`での並び順は`packages/core/src/cli-program.ts`で決めます。共通の確認・出力は`packages/core/src/cli-shared.ts`を使います。説明やオプションを変えたときは`packages/core/test/cli-help.test.ts`のスナップショットの差分を確かめて更新します。
- 受付の依頼の種類（`operations`）は、`packages/core/src/intake/operations/`の群ごとのファイルに1つの定義（操作名・依頼の形式・受領記録の結果の形式・本文の確かめ（本文を使う種類だけ）・処理）として書き、`packages/core/src/intake/operations/index.ts`の登録表の末尾に足します。受付の流れは`packages/core/src/intake.ts`、端末向けの機能一覧の値は`packages/core/src/intake/features.ts`、理由付きの拒否は`packages/core/src/intake/refusals.ts`にあります。新しい理由で断る例外は、`refusals.ts`の`refusalErrors`・`intakeReasonSchema`・`intakeErrorMessage`に足します（足さないと理由のない失敗として再試行され続けます）。種類を足したら`packages/core/test/intake-scenarios.ts`に代表の依頼を足し（受領記録と、書き込みの途中で止めるテストの両方が使います）、`intake-receipts.test.ts`（受領記録）と`packages/core/test/intake-registry.test.ts`（機能一覧）のスナップショットの差分を確かめます。依頼と受領記録は端末が読む形式のため、既存の種類の形は変えません。
- 次の一手・未解決に付ける本人の印（期日・手間の目安・連絡待ちなど`90_system/item-*/`の記録）の種類は、`packages/core/src/item-mark-kinds.ts`の定義表に1つの定義（種類・IDの接頭辞・名前・値の欄・読み取り・外した印の判定・置き場・引き取りで写すか）として足します。doctorとHOMEの不正な記録の表示、「やることに確定」での印の写し、項目の詳細の経緯はこの表を回して作ります。`packages/core/test/item-mark-kinds.test.ts`が、`90_system/item-*`の置き場がすべて表にあることを確かめます。
- HOME.mdは`packages/core/src/dashboard.ts`が欄を並べて書き出すだけにし、欄の中身は`packages/core/src/dashboard/`の欄ごとのファイル（`next-items.ts`は項目を読んで欄へ振り分ける、`next-section.ts`は次の一手・連絡待ち・先待ち・プロジェクト一覧の欄、`review-section.ts`は候補の欄、`status-section.ts`は受領と整理状況、`problems.ts`は失敗と競合・見直す方針・バックアップ）に書きます。HOMEの出力を変えたときは`packages/core/test/__snapshots__/dashboard-golden.home.md`の差分を確かめて更新します。
- 週次レビュー（`90_system/weekly-review.json`とふりかえりの「週次レビューの点検」）は、`packages/core/src/weekly-review.ts`が共通の読み取り（項目一覧・期日・完了の記録）と段の並び・合成・書き出しだけを持ち、段ごとの一覧の形（`defineStage`の`fields`）・項目からの集め方（`collect`）・点検の文（`*Digest`）は`packages/core/src/weekly-review/`の段ごとのファイルに書きます。新しい段はファイルを1つ足し、`weekly-review.ts`の`stages`の末尾（JSONのキーの順。アプリが読むため並べ替えない）と`digestOrder`の読む位置に1行ずつ足します。一覧や点検の文を変えたときは`packages/core/test/__snapshots__/weekly-review-golden.*`の差分を確かめて更新します。
- 本体とアプリ（Flutterクライアント）の両方に持つ規則（定例の次の回・期日の回と区分・期日が重なる日・文字数の数え方など）を足す・変えるときは、`scripts/export-rule-cases.mjs`に例を足し、`npm run build && node scripts/export-rule-cases.mjs`で`packages/core/test/fixtures/rule-cases.json`を書き直します（`packages/core/test/rule-cases.test.ts`が古いままのファイルを見つけます）。アプリの`test/rule_cases_test.dart`が同じ例でDartの規則を確かめます。
- Vaultの構成（フォルダー・生成物）や本人の操作（受付の`operations`）を足す・変える変更では、Vault向けの指示（`examples/vault-instructions/AGENTS.md`と`docs/prompts/`）も見直します。

基本検証はnpm ci、npm run check、npm test、npm run build、npm run demoです。記録の読み書き・項目の一覧・引き継ぎを変えたときは、前の版のVaultから失われるものがないかを`npm run upgrade-check`でも確かめます（CIの`upgrade`ジョブ。見本は`scripts/upgrade/sample.mjs`、意図した変更の一覧は`scripts/upgrade/compare.mjs`）。OpenClaw導入環境でのcheck:sdkは追加の互換検査として行います。VaultをAIから使うルールはexamples/vault-instructionsにあります。
- ツールが生成する設計・実装計画・途中レビュー・進捗ログなどの中間成果物は `.agent-work/` などのGit対象外領域へ保存し、コミットしません。`docs/superpowers/`・`docs/reviews/`・作業用の計画/判断ログも公開対象外です。README・利用手順・構成説明・現在の制限・最終的な検証状況は公開資料として整え、途中経過を残しません。
