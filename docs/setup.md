# 導入手順

まずREADMEのデモを試し、生成物と原文が分かれていることを確認してください。以下は自分の環境へ手動で導入する手順です。設定例とテンプレートは、そのまま常駐サービスへ登録しません。

既存環境を更新するときは、[共通更新コマンド](deployment.md)で開発用checkoutと運用コードを分離できます。初回移行後は、定期ジョブ等が参照する`runtime`を明示的な更新操作で入れ替えます。

## 1. Vaultと設定を決める

実データのない専用フォルダーを選びます。Vault、statePath、logging.dir、バックアップを分離してください。設定例は`examples/config.production.json`（mock）と`config.production.openclaw-infer.json`（実AI用）です。`YOUR_DISCORD_USER_ID`は自分の値へ置換し、Discordを使わない場合はcapture.allowedSenderIdsを空配列にできます。

設定ファイルをリポジトリの外へコピーし、パスと値を確認します。下記の山括弧は実際の値へ置き換えます。

```sh
node packages/core/dist/cli.js --config "<設定ファイルの絶対パス>" init
node packages/core/dist/cli.js --config "<設定ファイルの絶対パス>" doctor
```

最初はprovider=mockを使います。実AIへ切り替える場合は、モデルへ送る内容と利用枠・料金を確認し、設定済みのOpenClawを使うopenclaw-inferへ変更します。配布する設定例はagentを指定せず、OpenClawの設定済みの既定モデル/エージェントを使います。organize.llm.agentを追加する場合は、実在してモデル設定済みのIDを指定してください。ファイル入力だけで利用するためにDiscord用hubを新設する必要はありません。常駐実行ではPATHに依存せず、organize.llm.executableへ`command -v openclaw`で確認した実行ファイルの絶対パスを設定します。

## 2. ファイル同期と入力を設定する

Syncthingで新しいVaultを共有し、各端末は専用フォルダーで受け入れます。標準の除外例は[examples/syncthing.stignore](../examples/syncthing.stignore)です。除外は端末ごとに確認し、Input、90_system、HOMEを同期対象に残します。サンプルと実Vaultは別の共有にしてください。

以下の配布物をVaultへコピーします。

| ソース | Vault内の配置先 |
|---|---|
| examples/quickadd/context-hub.js | _ContextHub/scripts/context-hub.js |
| scripts/submit-input.mjs | _ContextHub/scripts/submit-input.mjs |
| packages/core/dist/secrets.js（`npm run build`で生成） | _ContextHub/scripts/secrets.mjs |
| examples/quickadd/templates/ | _ContextHub/templates/ |
| docs/prompts/file-input.md | _ContextHub/docs/file-input.md |
| docs/prompts/policy-check.md | _ContextHub/docs/policy-check.md |
| docs/prompts/handoff-summary.md | _ContextHub/docs/handoff-summary.md |
| docs/prompts/guided-capture.md | _ContextHub/docs/guided-capture.md |
| examples/vault-instructions/AGENTS.md | AGENTS.md |
| examples/vault-instructions/CLAUDE.md | CLAUDE.md |
| examples/vault-instructions/.claude/skills/guided-capture/ | .claude/skills/guided-capture/（Claude Code用。使わなければ省略可） |

AIに[資料の保存](prompts/vault-access.md#資料として保存する)を頼む場合は、本体と端末のMCPサーバーを更新し、保存スクリプトと秘密情報の検査規則（`secrets.mjs`）、利用指示も同じ版にそろえます。端末側に資料保存の許可が届くまでは、AIに保存させません。

各端末のObsidianでQuickAddを登録します。[QuickAdd手順](../examples/quickadd/README.md)を参照してください。モバイルでは同期アプリの提供状況と、Obsidianから共有フォルダーへアクセスできることを自分の端末で確認します。

Codex・Claude Codeは[Vault参照手順](prompts/vault-access.md)に従い、この端末の実パスで開きます。端末保存、同期、Miniの受領、AI整理は別の状態です。HOMEで確認してください。

## 3. Miniで受付と整理を試す

初回は確認用の短いメモだけを保存し、mockで受付からHOMEまで確認します。

```sh
node packages/core/dist/cli.js --config "<設定ファイルの絶対パス>" cycle --limit 2
node packages/core/dist/cli.js --config "<設定ファイルの絶対パス>" doctor
```

保存直後2秒未満のREQは書き込み安定待ちで次回へ回ります。失敗・競合・訂正未反映を確認し、原文を直接編集して解消しないでください。

実AIを試すときは入力IDを固定し、`organize --id <IN-ID> --limit 1 --thinking low --dry-run`で対象を確認します。その後、意図した送信と利用枠の消費を確認してdry-runなしで実行し、dashboardとdoctor、結果の同期を確認します。成功済みメモを実AIで再実行して検証し直しません。

## 4. OpenClaw連携を追加する場合

互換宣言は範囲で持ち、検査済み版はSDKスクリプトで別に管理します。導入版の公式docsと型で確認し、未検証版を推測で有効にしません。ホスト導入環境では[追加SDK検査](development.md)を実行します。

Discord入口を使う場合、既存OpenClawのDiscordが有効で、groupPolicyがallowlist、本人のメッセージを受け取れる状態を先に確認します。この条件を満たさない設定では補助スクリプトは停止します。トークンや既存の認可設定を推測で追加しません。

専用channel、guild、許可ユーザーのIDを自分の値で明示します。`--hub-config`には手順1でCLIに指定した同じHub設定ファイルの絶対パスを渡します。次は差分の生成例であり、設定を適用しません。

```sh
node scripts/openclaw-proposal.mjs "<既存OpenClaw設定の絶対パス>" --hub-config "<手順1と同じHub設定の絶対パス>" --guild-id "<guild ID>" --channel-id "<channel ID>" --allowed-sender-id "<本人のuser ID>"
```

複数の許可ユーザーは`--allowed-sender-id`を繰り返します。IDは17〜20桁の文字列です。この補助スクリプトは明示mainと追加hubの限定構成だけを扱い、未知のエージェント構成や既存値の競合では止まります。出力内容と既存経路への影響を確認し、設定バックアップを取ってから自分の環境へ手動で適用してください。

プラグインのリンク先はこのrepoの`packages/openclaw-plugin`です。導入版の`openclaw plugins install --link`等の手順に従います。

続いてhubの実設定でworkspaceを確認し、次のファイルを配置します。補助スクリプトの提案先は`~/.openclaw/workspace-hub`ですが、設定差分を適用するだけではファイルは配置されません。

| ソース | hub workspace内の配置先 |
|---|---|
| examples/openclaw-workspace/AGENTS.md | AGENTS.md |
| examples/openclaw-workspace/skills/ | skills/（各ctx_*のSKILL.mdを保持） |

リポジトリのルートで実行する例です。workspaceを変更した場合は変数を合わせてください。既存のAGENTS.mdや同名スキルはコピーせず保持するため、先に差分を確認し、必要な内容を自分で統合します。mainや別エージェントのworkspaceへコピーしないでください。

```sh
CTX_HUB_WORKSPACE="$HOME/.openclaw/workspace-hub"
for CTX_HUB_FILE in examples/openclaw-workspace/AGENTS.md examples/openclaw-workspace/skills/*/SKILL.md; do
  CTX_HUB_REL=${CTX_HUB_FILE#examples/openclaw-workspace/}
  CTX_HUB_TARGET="$CTX_HUB_WORKSPACE/$CTX_HUB_REL"
  if [ -e "$CTX_HUB_TARGET" ] || [ -L "$CTX_HUB_TARGET" ]; then
    printf '既存ファイルを保持: %s\n' "$CTX_HUB_TARGET"
    continue
  fi
  mkdir -p "$(dirname "$CTX_HUB_TARGET")"
  cp -n "$CTX_HUB_FILE" "$CTX_HUB_TARGET"
done
```

設定と配置を確認後、サービス再起動や実接続は影響を確認してから実施します。導入版の公式手順で`openclaw skills list --agent hub`等を使い、hubからctx_find、ctx_resume、ctx_recent、ctx_pending、ctx_helpの5スキルが見えることを確認してください。Discordのコマンド一覧への登録も確認し、本人用チャンネルで`/ctx_help`と`/ctx_find <確認用キーワード>`を試します。表示されない場合はworkspaceとスキルの読み込み、`commands.nativeSkills`等の導入版の設定を調べ、通常モデルの返信をコマンド実行成功と扱わないでください。

## 5. 定期化と自動起動

手動での受付・実AI整理・結果返送を確認後、導入版のOpenClaw automationsでcommandジョブを登録します。nodeとCLIは絶対パス、設定はCONTEXT_HUB_CONFIGで指定し、初回はdisabledで内容を確認します。

構成例は60分ごと、`cycle --limit 2 --thinking low --quiet-empty`、300秒、通知なしです。既存IDを記録して二重登録せず、最初の自然な自動実行を履歴とHOMEで確認します。モデル不要の受付は設定のmaxItemsPerRun、AI処理枠はlimitで別に制限されます。アプリから送った依頼（次の一手の追加・完了・期日など）が現状に反映されるまでの待ち時間は、この間隔で決まります。買い物のような単発のやることや定例をアプリから日常的に使うなら、間隔を10〜15分に短くします。整理待ちのメモ・答え待ちの問いがない回は、整理のためにモデルを呼ばず、整理に失敗したメモを毎回やり直すこともありません（週次の統合・読み直しなど、メモがなくてもモデルを呼ぶ処理の回数は、間隔を短くしても増えません）。一方で、HOME.mdは更新時刻を含むので実行のたびに書き直され、端末への同期の回数は実行の回数だけ増えます。同期の負荷や電池の持ちが気になるときは、間隔を長めにします。新しい行がある回は、[似た行の言い換えの判定](work-records.md#ほぼ同じ行のまとめ)で最大60秒（`dedupe.timeoutSec`）モデルを待つので、その分もジョブの制限時間に含めます。[週次の統合](weekly-synthesis.md)を有効にする場合は、整理に掛かる時間と`synthesis.timeoutSec`（既定150秒）の合計が、ジョブの制限時間に収まるようにします。[調べてまとめる](research.md)を有効にする場合は、1件で最大約12分（既定の設定）掛かるので、ジョブの制限時間をその分長くします（計算は[調べてまとめる](research.md#設定)を見てください）。 `--quiet-empty`は、新しく処理したものも失敗・競合もない回だけ`NO_REPLY`を出します。受付の拒否・受付ロックを取れず依頼を処理しなかった回・整理の失敗・週次の統合の失敗に加えて、問いへの答えの処理・作業記録の下書き・経緯・資料棚・人ごとの見返し・古い依頼のまとめが止まった回と、Gitへの記録に失敗した回も、結果を出して終了コード1で終わります（派生物なので`cycle`の残りの処理は続けます）。個々の問いに答えられなかっただけの回は、結果を出して終了コード0で終わります。Gitのリポジトリに届かない設定のままだと毎回終了コード1になるので、設定を直してください。

### 保存したらすぐ受け取る（任意）

アプリから送った依頼の反映を`cycle`の次の回まで待たせないために、受付だけを動かし続ける見張りを足せます。

```sh
node packages/core/dist/cli.js --config "<設定ファイル>" ingest --watch
```

- `Input/`を3秒ごとに見て、最後の依頼が届いてから20秒たつと、受付とHOMEの作り直しだけを行います。続けて操作している間は、最後の1件から待ちます。20秒は、アプリの「取り消す」が出ている12秒より長くするための値で、`--settle <秒>`で変えられます。
- 受付ではモデルを呼びません。メモの整理・調べてまとめるなどは、これまでどおり`cycle`が行います。`cycle`の登録はそのまま残してください（見張りが止まっていても、`cycle`が受け付けます）。
- `--answer`を付けると、受け付けた後に、アプリから届いた問い（[記録に聞く](ask.md)）へ続けて答えます。問いだけを`cycle`より早く答えるもので、モデルを呼ぶ回数と1日の上限（`ask.dailyLimit`）は変わりません。答えている間も受付は続けます。`cycle`が動いている間は答え始めず、60秒ごとに見直します。答えている途中に`cycle`が始まったときは、`cycle`がその1件（`ask.timeoutSec`。既定90秒）を待ってから進みます。見張りが1つの問いを試すのは1回だけで、答えられなかった問い（1日の上限・OpenClawのコマンドを起動できない・Gatewayが止まっている）は、答え待ちのまま`cycle`に任せます。[根拠に加わりうるメモの受付や整理がまだのとき](ask.md#使い方)も、`cycle`に任せます。
- HOMEを書き直すのは、依頼を受け付けたか断った回だけです。端末への同期の回数は、操作のまとまりの数だけ増えます。
- `cycle`と重なったときは、相手が動いている間、見張りの受付は合計で最大60秒待ちます。`cycle`は、整理・統合・問い・調べもののそれぞれで、60秒に`ask.timeoutSec`を足した時間（既定で150秒）まで待ちます。ふつうは1件の答えを待つだけなので、`--answer`を付けるときは、`cycle`のジョブの制限時間を150秒長くします。同じ依頼を同時に処理しないよう、受付の間は受付ロックを持ちます。
- 受付やHOMEの作り直しを試した回は、件数を1行のJSONで標準出力へ書きます（依頼の本文は書きません。同じ失敗が続くときは1回だけ書きます）。
- 添えたファイルが遅れて届く依頼は、ファイルが届いてから20秒待って受け付けます。

常駐させる例は`examples/launchd/com.context-hub.intake-watch.plist`です。`__NODE_BIN__`・`__REPO_PATH__`・`__CONFIG_PATH__`・`__HOME__`を絶対パスへ、`__PATH__`を`node`と`openclaw`のあるフォルダーを含むPATH（例: `/opt/homebrew/bin:/usr/bin:/bin`。launchdは端末のPATHを引き継ぎません）へ置き換え、問いに答えさせないなら`--answer`の行を消し、`plutil -lint`で確かめてから登録します。更新ツールを使っている場合は、[運用設定の`launchd.intakeWatchPlist`](deployment.md#1-一度だけ設定する)にもこのplistを書きます（書かないと、更新中も見張りが動き続けます）。

### ファイル同期を使えない端末から読み書きする窓口（任意・試作）

iPadのように、Syncthingなどのファイル同期を動かし続けられない端末のために、アプリがHTTPで読み書きする窓口を足せます。
アプリは読んだ記録を端末に写して持ち、圏外で書いたメモは端末に預かって、つながったときに送ります。

```sh
node packages/core/dist/cli.js --config "<設定ファイル>" app-server token
node packages/core/dist/cli.js --config "<設定ファイル>" app-server run
```

- `app-server token`は、アプリに入れる合鍵を作って1回だけ表示します。Mac miniにはSHA-256だけを状態ディレクトリの`app-server.json`に残します。もう一度実行すると新しい合鍵になり、前の合鍵はすぐ使えなくなります（端末をなくしたときも、これで止められます）。Vaultの場所を変えると窓口は断るようになるので、合鍵を作り直してつなぎ直します。つなぎ直すと別のVaultとして扱うので、場所を変える前に、端末に送っていないものが残っていないことを確かめてください。
- `app-server run`は、このMacの中（`127.0.0.1:8787`。`--port`で変えられます）だけで待ち受けます。ほかの端末からは、[Tailscale Serve](https://tailscale.com/kb/1312/serve)のような、自分の端末だけが通れる暗号化された経路を通します。**Tailscale Funnelやルーターのポート開放で、インターネットへ公開しないでください。**

```sh
tailscale serve --bg 8787
tailscale serve status
```

- `tailscale serve status`に出る`https://<Macの名前>.<tailnetの名前>.ts.net`を、アプリの「Mac miniにつなぐ」に合鍵と一緒に入れます。端末にもTailscaleを入れ、同じtailnetに入れておきます。
- 窓口でできるのは、アプリが読む記録（`05_files`などを除く`.md`・`.json`）を読む、依頼を`Input/`に1件置く、まだ受け付けていない依頼を取り下げる、の3つだけです。原文・生成物は書きません。モデルも呼びません。
- 置いた依頼は、同期で届いた依頼と同じく`ingest`・`cycle`が受け付けます。早く受け取らせるには、上の見張り（`ingest --watch`）を併せて動かします。
- 端末には記録の写しが残ります。合鍵を持つ端末は、アプリが読む記録をすべて読めます。合鍵は端末1台分だけで、端末ごとには分けられません。
- 試作のため、添えたファイル（`05_files`）の読み書きにはまだ対応していません。
- 受け付けた要求の内容は記録に残しません。失敗した理由だけを1行のJSONで標準出力へ書きます（同じ失敗は1時間に1回だけ）。

常駐させる例は`examples/launchd/com.context-hub.app-server.plist`です。置き換える場所と確かめ方は、上の見張りの例と同じです。更新ツールはまだこの窓口を止めたり動かし直したりしません。本体を更新した後は、`launchctl kickstart -k gui/$(id -u)/com.context-hub.app-server`で動かし直してください（それまでは前の版のまま動きます）。

### launchdの例

launchdの例は`examples/launchd/`にあります。`__HOME__`、`__REPO_PATH__`、`__SYNCTHING_BIN__`、`__SYNCTHING_PROFILE_PATH__`を実際の絶対パスへ置換し、既存プロファイルや端末IDを確認してから使用します。バックアップ用の`__VAULT_PATH__`と`__BACKUP_DIR__`は、手動バックアップで確認した同じVault・保存先にします。EnvironmentVariablesの保持日数も確認します。バックアップを暗号化する場合は、`CTX_BACKUP_AGE_RECIPIENTS`と`CTX_BACKUP_AGE`を追加します（[バックアップを暗号化する](operations.md#バックアップを暗号化する任意)）。バックアップを定期的に確かめる`com.context-hub.backup-verify.plist`は、`__NODE_BIN__`（Node.js 24の絶対パス）と`__CONFIG_PATH__`（設定ファイルの絶対パス）も置換し、設定の`backup.dir`を同じ保存先にします。未展開のテンプレートをそのまま登録しないでください。

XMLの特殊文字を含むパスは適切にエスケープし、展開したplistを`plutil -lint`で検査してから登録します。
