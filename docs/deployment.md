# 取得済みリポジトリから更新する

`npm run deploy`は、取得済みのGit commitから運用コードを別のディレクトリへ準備し、確認した更新だけを適用します。開発用checkoutをbuildしても、分離後の運用コードは変わりません。

操作は`plan`・`apply`・`status`の3つです。Gitの取得は利用者が行います。新しい常駐サービスや配布サービスは不要です。

## 対応範囲

- Node 24以上、npm、Git、tarを使用します。サービス制御はmacOSの利用者LaunchAgentとOpenClaw **2026.9.9**・**2026.12.13**が対象です。
- 既存の1つの`cycle` command automation、指定した同期・日次backup・週次backup-verify・[受付の見張り](setup.md#保存したらすぐ受け取る任意)のLaunchAgentを扱います。ジョブや認証は新規登録しません。
- OpenClawを使わない構成では`openclaw: null`を明示できます。各LaunchAgentも未使用なら`null`にします。外部のWriterや同期を使っているのに未使用と指定しないでください。宣言したサービスだけを停止します。
- Vault形式の変換、Windows/Linuxのサービス管理、Flutterアプリ更新、Codex/Claude Codeのグローバル設定・hook、独自の起動スクリプトは対象外です。

## 1. 一度だけ設定する

[設定例](../examples/deployment.sample.json)をリポジトリ外へコピーし、パスと既存ジョブIDを自分の値に置き換えます。例のパスをそのまま実行しないでください。未使用のサービスは、項目を残して`null`にします。`openclaw.automationId`も未使用なら`null`です。

| 項目 | 内容 |
|---|---|
| `hubConfigPath` | 現在使っているHub設定の絶対パス |
| `installDir` | 運用コード・更新記録の保存先。Vaultと取得元checkoutの外 |
| `previousRuntimePath` | 初回移行前にジョブ・backupが参照しているリポジトリの絶対パス |
| `openclaw` | 実行ファイル、実設定、既存Gatewayのplist、既存automation ID。使用しなければ`null` |
| `launchd` | 制御する同期・backup・backup-verify・受付の見張り（`intakeWatchPlist`）のplist。それぞれ使用しなければ`null`。`intakeWatchPlist`は省略でき、省略は`null`と同じ |
| `preserveAssets` | 独自管理として更新対象から外す配布IDの配列 |

設定と制御ファイルもリポジトリ・Vault・`installDir`の外に置きます。管理対象の所有者と書き込み権限、symlinkを経由しないことを確認します。認証を含む設定・バックアップ・更新領域をGitや公開フォルダーへ入れないでください。

Hub設定の`statePath`と`logging.dir`は、入れ替える`runtime`や`updates`内に置けません。ディレクトリ名の大文字・小文字の違いも含めて配置を検査します。

automationを指定する場合は、Gatewayの稼働中に始めます。`payload.argv`がNode・旧CLI・`cycle`で始まり、`payload.env.CONTEXT_HUB_CONFIG`が同じHub設定を参照する既存ジョブが対象です。それ以外は既存構成を変更せず停止します。

初回には、版が記録されていない既存環境も「既存版不明・初回の基準登録」として確認します。明示した旧参照との一致と新版の`doctor`を確認し、適用前バックアップ後に移行します。旧checkoutやその未コミット変更は保持します。

受付の見張りを後から足すときは、見張りに対応した版（`ctx ingest --help`に`--watch`がある版）へ先に更新します。その後でplistの`cli.js`を`installDir/runtime/packages/core/dist/cli.js`にして登録し、`launchd.intakeWatchPlist`へ書きます。書いた後の更新では、ほかのサービスと同じく停止してから入れ替え、稼働中に戻ったことまで確かめます。

## 2. 更新内容を確認する

リポジトリで実行します。

```sh
git pull --ff-only
npm run deploy -- plan --config "<deployment.jsonの絶対パス>"
```

未コミット変更のないHEADを`git archive`で候補へ取り出します。無視されている個人設定、既存`dist`、`node_modules`、worktreeはコピーしません。候補内で依存導入・check・全テスト（並列数2）・build・mock demoを行います。全テストには10分以上かかることがあります。全テストは1時間、ほかの検査は10分で終わらなければ、時間切れとして止めます。npmの依存取得にはネットワークが必要です。

`plan`は運用コードや配布先を書き換えず、サービスも停止しません。Hub設定は新版で読み取り専用検査します。実モデルや`cycle`・`organize`は呼び出しません。候補・ログは`installDir/updates/<plan-id>/`に保存します。

出力のcommit、変更対象、制御するサービス、保持対象を確認してください。配布物に独自変更があれば、IDを示して止まります。手動で内容を統合するか、そのIDを`preserveAssets`へ追加してからplanを作り直します。例えば`vault-agents`を指定するとVaultのAGENTS.mdを独自管理として保持します。ID一覧は[scripts/deploy/manifest.json](../scripts/deploy/manifest.json)にあります。

前の版が配り、新しい版では配らないファイルは、更新では消しません。残っているものを`retiredFiles`に示すので、要らなければ更新の後に手で消してください。

## 3. 確認したplanを適用する

出力された`applyCommand`を実行します。

```sh
npm run deploy -- apply --plan "<表示されたplan.json>" --confirm "<表示されたplanHash>"
```

計画作成後にOpenClawを更新した場合は、対応版同士でも新しく計画を作り直してください。確認後にOpenClawの版・設定・配布物・候補・取得元が変わっていれば、サービス操作前に止まります。変更があればplanを作り直してください。AIに依頼する場合も、具体的なplanを確認して適用を指示します。

適用では元のサービス状態を記録し、ジョブ・同期等を一時停止して共通Vaultロックを取得します。Vaultと変更対象をバックアップし、アーカイブを最後まで読めることを確かめてからコードと配布物を切り替えます。`doctor`・設定・Gatewayを検査して、元が稼働中だったものだけを再開します。追加の手動整理はしません。OpenClawの設定ファイルは書き換えません。

Gatewayが応答することと、同期等の常駐サービスが稼働状態へ戻ったことを確認してから完了します。backup等の予定実行型ジョブは登録状態の復帰を確認します。

初回だけ、automation・backup等のコード参照先を`installDir/runtime/`内の固定パスへ変更します。以降は停止中にruntimeを入れ替えます。前版は更新領域の`previous-runtime/`へ保持します。同じcommitで変更がなければ再配置せず終了します。

内容と記録の整合を確認できる既存の受付失敗（理由のない失敗。理由付きの拒否はdoctorの異常に数えないため含みません）・受付の停止回復待ち（以前の版が理由付きで断った依頼に残した停止回復記録は、更新後の次の受付で片付くまでここに出ます）は、`plan`の`existingIntakeIssues`に表示して保持します。適用直前と更新後に、診断が増えていないことと、残っている対象の受付ファイル・停止回復・失敗記録の内容を照合します。再試行時刻だけの変更と問題の解消は許可します。破損・競合・ロック異常など、それ以外の診断は更新を止めます。更新処理が受付を再実行したり、失敗記録を削除したりすることはありません。

## Discord連携を外す（v0.1.0以前から更新するとき）

v0.1.0までの本体には、Discordの専用チャンネルから保存・検索するOpenClawのプラグイン（`context-hub`）と、ObsidianのQuickAddから入力するスクリプトが入っていました。今の版には入っていません。プラグインをOpenClawに登録したままでは、`plan`は何も変えずに止まります。次の順で外してから`plan`を作ってください。取り込み済みのメモはそのまま残ります。

1. OpenClawの設定ファイルの写しを取ります。
2. 専用チャンネルを止めます。`channels.discord.guilds.<guild ID>.channels.<channel ID>.enabled`を`false`にします。**プラグインより先に行ってください。** 先にプラグインを外すと、そのチャンネルの投稿にエージェントのモデルが答えるようになります。Discordをほかの用途にも使っている場合は、`channels.discord`の全体は止めないでください。
3. `bindings`から、専用チャンネルを`hub`へ割り当てている行を消します。
4. プラグインを外します。
   1. 先に`plugins.load.paths`から、`packages/openclaw-plugin`で終わる行を消します。初回移行で参照先を変えているため、残したままだと次のコマンドが`no authoritative package-owner metadata`で止まります。この間、`openclaw config validate`はプラグインが見つからないと警告しますが、設定は有効なままです。
   2. `openclaw plugins uninstall context-hub --dry-run`で消えるものを確かめてから、`--dry-run`なしで実行します。`plugins.entries`に残る`"enabled": false`の印は、そのままで構いません。
   3. `is not associated with a tracked package install`と出て止まったら、OpenClawに導入の記録がありません。`plugins.entries`の`context-hub`を手で消してください。
5. `hub`エージェントの`tools.alsoAllow`から`context-hub`を消します。**`hub`エージェントそのものは、Hub設定の`organize.llm.agent`が`hub`なら消さないでください**（メモの整理に使っています）。
6. `openclaw config validate`で設定を確かめ、上の手順で更新します。
7. 更新の後に、`retiredFiles`に出たファイル（Vaultの`_ContextHub/scripts/context-hub.js`・`_ContextHub/templates/`と、`hub`のworkspaceの`AGENTS.md`・`skills/ctx_*`）を、要らなければ消します。Vaultのファイルは1台で消せば、ほかの端末からも消えます。

Hub設定の`capture.allowedSenderIds`・`retrieve.discordMaxChars`と、更新の設定の`workspacePath`、`preserveAssets`に書いた配布をやめたファイルのID（`quickadd`・`template-*`・`hub-*`）は、残っていても読み込みます（使いません）。

## 状態・復旧

```sh
npm run deploy -- status --config "<deployment.jsonの絶対パス>"
```

現在のcommit、管理対象の変更（`drift`）、保持対象、未完了操作をJSONで返します。未完了または変更があれば終了コード1です。未導入の`commit: null`は終了コード0です。

新Writerを再開する前の通常エラーでは、確認できる範囲だけ元へ戻します。Gateway等を再開した後の失敗は、旧コードやVaultを自動復元せず、対象サービスすべての停止を試みて復旧待ち状態を残します。`status`の`pending.stopResults`で各停止の確認結果を返します。未確認の対象は停止済みと判断せず、設定・バックアップ・journalを保存先で確認してください。バックアップにはHub設定・deployment設定・OpenClaw設定・指定したplistも含まれます。

元の版へ戻す復旧でも、サービス再開前にjournalへ記録します。その再開が失敗した場合も停止を試み、`pending.failure`に元の失敗、`pending.recoveryFailure`に復旧中の失敗を残します。再開を始めた後の復旧待ちは自動再実行しません。

強制終了などで途中に止まった場合は、まず`status`を確認します。全Writer停止と所有PIDの終了を確認したうえで、共通Vaultロックの残骸は既存の`ctx doctor --unlock`で回収します。その後、同じplanとhashでapplyを再実行します。更新専用ロックは同じplan・死亡PID・journalの一致が確認できる場合だけ回収します。別の変更や再開済みWriterがある場合は自動再開しません。ロックを手で削除して処理を強行しないでください。

Vault形式の異なる更新と旧commitへの巻き戻しは通常のapplyでは扱いません。[復元手順](operations.md#復元テスト)で別のVaultへ復元して確かめます。初回に指定した旧checkoutを削除する前に、独自のhook等から参照されていないことも確認してください。方針hookを利用している場合は、初回移行後にruntime内の`prepare-policy-setup.mjs`から差分を準備する[既存の設定手順](policies.md)を使います。

更新領域は自動削除しません。運用版、未完了操作、必要な復元点を確認したうえで、不要な**完了済み**更新領域をVault外の通常のファイル管理で整理してください。`runtime`と`deployment-state.json`、未完了操作の領域は残します。
