# Codex・Claude CodeからContextHubを読む

同期済みVaultのAGENTS.mdを共通ルールとし、Claude Codeは隣のCLAUDE.mdから`@AGENTS.md`で読み込む。開発リポジトリのAGENTS.mdは開発用の規約なので、Vaultへそのままコピーしない。

配布元は[共通AGENTS.md](../../examples/vault-instructions/AGENTS.md)と[CLAUDE.md](../../examples/vault-instructions/CLAUDE.md)。本番への新規配置・既存指示の変更は、対象と内容を確認した本人の依頼に基づいて行う。端末のVaultの実際の保存先を使い、Miniの絶対パスを別Macへそのまま流用しない。

本人操作 `work-change` はAIから送信しない。移行・再整理の `work-migrate` と `work-reread` は本人専用。`90_system/work/` は個人用のため、直接読み書きしない。提案を本人の確定事項として扱わない。本人の項目の確認を依頼されたときは読取専用の `contexthub_work` を使う。候補は本人に求められたときだけ指定し、更新中の件数を確定値として扱わない。

本人の一覧へ切り替えた後は、`contexthub_resume` と `contexthub_context` で業務日と世代を確認する。`contexthub_today` は共有された今日の順で読み、`contexthub_decisions` は有効な決定の参照先として使う。本人用の補足を許した設定でも、結論と理由は非公開。内容が必要なら本人に確かめる。準備中・停止中・同期途中は待ち、従来のHOME・NOWや旧キーで現在の項目を推測しない。

## Vaultを作業フォルダーとして開く

CodexまたはClaude Codeで、この端末に同期されたVaultのルートを作業フォルダーにして新しいセッションを始める。初回は次の依頼で、読み込んだ場所とルールを確認する。

```text
このフォルダーのContextHub利用指示を読み、Vaultの場所、参照する順序、保存方法を短く説明してください。今回は読み取りだけにしてください。
```

その後は「ContextHubを読んで、対象プロジェクトの現在地と次の一手を教えて」のように依頼する。AIはHOME→対象プロジェクトのNOW→必要な原文を参照する。対象が不明ならプロジェクト候補を確認する。

ローカルファイルを直接参照する場合も、読んだ本文は選択したAIモデルで処理される。対象を絞って参照する。ファイルへのアクセス可否は各アプリの権限設定にも依存し、指示書の配置だけでは権限は変わらない。

## 普段の開発プロジェクトから参照する

Vaultを別の場所に置いたまま開発する場合、その開発プロジェクトで読み込まれる既存指示に、下記を追記する。既存指示は置き換えず、本人が指定したプロジェクトだけを設定する。

CodexのAGENTS.mdに加える例。山括弧の値を、この端末のVaultの絶対パスへ置き換える。

```markdown
## ContextHub

ContextHubのVaultは `<この端末のVaultの絶対パス>` にあります。
ContextHubを参照する依頼や保存依頼では、まずVault直下のAGENTS.mdを読んで、その利用ルールに従ってください。
記録の参照はHOME.mdから始め、対象プロジェクトのNOWと必要な原文へ進んでください。
```

Claude CodeのCLAUDE.mdに加える例。パスを置換し、空白を含む場合は各空白をバックスラッシュでエスケープする。実際のファイルでは`@...`を引用符やコードブロックで囲まない。

```markdown
@/この端末のVaultの絶対パス/AGENTS.md

ContextHubを参照する依頼では、上記VaultのHOME.mdから対象プロジェクトと必要な原文へ進んでください。
```

Codexは主な作業フォルダーに応じてAGENTS.mdを探索する。Claude Codeも追加ディレクトリへのアクセス許可だけでは、そこのCLAUDE.mdが標準で読み込まれるとは限らない。別プロジェクトから使う際は上記の参照を明示する。Claude Codeの外部importの確認画面が出た場合は、本人が表示されたパスを確認する。

## MCPで読み書きする

Vaultのファイルを直接読ませる代わりに、ContextHubのMCPサーバーを登録すると、エージェントは現在地・方針・検索の結果を決まった手順で受け取れる。読む順序や「読まない記録」の約束をモデルに任せずに済む。MCPを使えない環境では、上の直接参照の方法をそのまま使う。

### 出すツール

| ツール | 種類 | 中身 |
|---|---|---|
| `contexthub_work` | 読取 | 本人の一覧の共有範囲。決定は参照先のみ。候補は本人が求めたときだけ `candidates: true` を指定する |
| `contexthub_resume` | 読取 | 切り替え後は現在地と、本人の一覧の項目・決定の参照先。切り替え前は望む結果・やらないこと（本人が決めた範囲の外。これに当たる作業はしない）・現在地（「本人が書いた（日付）: 」の行は、本人が自分の言葉で書いたもの。「現在地の下書き（AIのまとめ・未確認）」の欄は、AIがメモから推定した未確認のもの）・次の一手・未解決と、本人が決めたことの直近5件（`ctx resume`） |
| `contexthub_context` | 読取 | 切り替え後は方針と再開用の資料。切り替え前は有効方針を含む文脈。`max_chars`の既定は設定の`retrieve.contextMaxChars`（`ctx context`） |
| `contexthub_find` | 読取 | 原文・アイデア・知識・NOW・片付けた項目（`kinds: done`）の検索（`ctx find`） |
| `contexthub_policies` | 読取 | 有効方針（`ctx policies`） |
| `contexthub_decisions` | 読取 | 切り替え後は有効な決定の件数と参照先だけ。切り替え前は本人が決めたことの一覧（`ctx decisions list`）。問い・選んだ案・理由・見送った案・答え合わせの結果。前に見送った案を勧めるときは、前の結論に触れてから何が変わったかを示す |
| `contexthub_pending` | 読取 | 未整理・整理失敗の入力（`ctx pending`） |
| `contexthub_today` | 読取 | 切り替え後は共有した選択と期限・取りかかり中を本人の一覧の順に返す。切り替え前は今日の見通し。返事が来たかもしれない連絡待ち・取りかかり中・動けるようになった項目・見直す日が来た連絡待ちと、期限切れ・今日・7日以内の期日（HOMEの「次の一手」の先頭と期日の欄と同じ規則）。`project`で1つのプロジェクト（`_unassigned`ならプロジェクト未定の行動）に絞れる |
| `contexthub_item` | 読取 | 切り替え後は本人の一覧を案内。切り替え前は1つの次の一手・未解決の詳細。手順の全体と今の1歩・添えた資料・先に済ませること・期日などの印・元のメモ・経緯（`ctx item show`）。`item`には項目キーか本文の一部を渡す |
| `contexthub_day` | 読取 | ある1日に書いたメモ・完了と解決にした項目・片付けた定例の回・締めと週次レビュー（`ctx day show`）。`date`を省くと今日 |
| `contexthub_period` | 読取 | 月（`YYYY-MM`）か年（`YYYY`）のふりかえり（`ctx period`）。終えたプロジェクト・越えた節目・閉じた目標・決めたことと答え合わせ・片付けた項目・数字の始めと終わり。`period`を省くと今月 |
| `contexthub_links` | 読取 | 本人がメモに書いた`[[ ]]`リンクの、指している先とそれを指しているメモ（`ctx links`）。`target`に記録ID・`project:ID`・`person:ID`か名前、`unresolved: true`で解決できないリンク |
| `contexthub_delegated` | 読取 | 切り替え後は本人の一覧を案内。切り替え前は本人が「AIに任せる」の印を付けた、片付いていない項目の一覧（`ctx item delegated`）。置き場・項目キー・本文・任せた日・相手・ひとこと・最後に動いた日・期日・手順・添えた資料・最後の質問と本人の答え。`project`で置き場、`to`で相手のAIを絞れる（相手を決めていない項目も含む） |
| `contexthub_ask_owner` | 書込 | 任された項目について、本人に聞かないと進められないことを質問として1つ残す（`Input/`へREQとして新規作成）。`choices`で答えの候補を4つまで添えられる。答えは`contexthub_delegated`の`question`に返る |
| `contexthub_save_reference` | 書込 | 本人が依頼した週報・仕様書・比較レポートなどを[資料として保存](#資料として保存する)。本文1件を新規作成し、整理用のAIには送らない |
| `contexthub_save_work_summary` | 書込 | 作業要約を`Input/`へREQとして新規作成（`submit-input.mjs --kind work-summary`と同じ形式）。`items`でこのセッションで取り組んだ項目（キーと、進めた／終えたと思う）を添えられる |

- 取りかかり中のひとこと・連絡待ちの相手・話す相手・決めたことの結論と理由・1日の締めの明日へのひとこと・月と年のひとことは、HOMEとアプリにだけ示す本人のメモなので、`contexthub_today`・`contexthub_item`・`contexthub_decisions`・`contexthub_resume`・`contexthub_day`などは既定では返さない（項目の欄は`null`にし、経緯の文からも外す）。別のAIに読ませてよい場合だけ、設定ファイルに`"mcp": { "includePersonalNotes": true }`を書いてサーバーを起動し直す。このときの`contexthub_item`・`contexthub_day`の結果は`ctx item show`・`ctx day show`と同じになる。
- **任された項目以外を勝手に始めない。** 本人が「任せた項目をやって」と頼んだときに`contexthub_delegated`で一覧を読み、本人が選んだ項目か、一覧にある項目だけに取りかかる。印を付けても作業は自動では始まらない。作業要約では取り組んだ項目を`items`で名指しすると、HOMEの「AIに任せた」に最後に動いた日が残る。完了は本人が報告する。
- 「AIに任せる」のひとことは任されたエージェントに渡すためのものなので、`contexthub_delegated`と`contexthub_today`は返す（伏せ字は通す）。「頼まれたこと」の相手は連絡待ちの相手と同じく本人のメモとして扱い、既定では返さない。未解決に本人が並べた選択肢（名前・良い点・気になる点）も本人のメモとして扱い、`contexthub_item`は既定では件数と並べた日だけを返す。AIは選択肢を並べず、選ばない。
- `contexthub_item`の`item`に本文の一部を渡して1件に決まらないときは、候補の本文と項目キーを失敗として返す。キーを選んで呼び直す。項目は片付いていないものから探し、なければ片付いた項目からも探す。
- 秘密情報らしい文字列は、項目の本文や日ごとのメモを抜粋する前と、JSONにする前の値ごとに伏せる（切った境目や引用符の中の値も残さない）。
- 読取の結果は同名のCLIと同じ。別のAIへ渡るため、秘密情報らしい文字列は`[伏せ字:種類]`に置き換える（`context`は元から伏せている）。読取ツールはVaultに書き込まない。
- `resume`・`context`・`policies`でプロジェクトを省くと、クライアントが渡す作業フォルダー（MCPのroots。渡さないクライアントではサーバーを起動したフォルダー）を設定の`policy.projectRoots`に照らして決める。対応がない、複数のプロジェクトに分かれる、または対応付けたプロジェクトが未登録のときは、`resume`・`context`は登録済みプロジェクトの一覧を返して指定を求め、勝手に選ばない。`policies`は共通の方針だけを返す。`find`は作業フォルダーで絞らない。
- 書込は作業要約・資料の保存と、任された項目についての質問だけ。整理・承認・却下・訂正・状態変更・完了報告などの本人操作は出さず、モデルも呼ばない。保存前に、この端末の設定で受付と同じ検証（本文1〜`capture.maxInputChars`文字、作業日の範囲、指定したプロジェクトが登録済みか）を通し、通らなければREQを作らない。Miniの設定（上限など）がこの端末と違うと、ここで通ってもMiniで断られることがある。作業要約で、作業フォルダーから決めたプロジェクトが未登録（未作成・未同期）なら、未指定で保存する。結果はREQ IDと「端末保存済み（Mini未受領）」で、同期後にMiniが受け付ける。作業要約を受け付けた後の整理待ちは`contexthub_pending`に出るが、REQ IDは出ず、受付で断られたものも出ない。断られたかどうかは本人がHOMEで確かめる。
- **作業要約の保存は、本人が「ContextHubへ保存して」と頼んだときだけ使う。** ツールの説明にも同じことを書いているが、自動許可にはしない（下の設定例）。
- **質問（`contexthub_ask_owner`）は、任された項目で本人に聞かないと進められないときだけ使う。** その場で本人に聞けるとき、調べれば分かること、確認のためだけの質問には使わない。1つの項目に答えていない質問は1つまで。答えを待つ間は、聞かなくても進められるところまで進める。取り下げられた質問は繰り返さない。[AIからの質問](../work-records.md#aiからの質問)

### 準備

この端末でリポジトリを取得してビルドする（Node 24）。

```sh
git clone https://github.com/mozuq-lab/context-hub.git
cd context-hub
npm ci && npm run build
```

起動コマンドは`node <リポジトリの絶対パス>/packages/mcp-server/dist/index.js`。Vaultの場所と`policy.projectRoots`は既存の設定ファイルから読む（`--config <設定ファイル>`、省くと`CONTEXT_HUB_CONFIG`か`~/.config/context-hub/config.json`）。Vaultだけを同期している開発用Macで設定ファイルがなければ、`--vault <この端末のVaultの絶対パス>`だけでも起動できる。その場合は作業フォルダーの対応がないため、プロジェクトはツールの`project`引数で指定する。作業フォルダーから決めたい場合は、この端末用の設定ファイルを作り、`vaultPath`と`policy.projectRoots`（この端末のリポジトリの絶対パス）を書く。設定を変えたら、エージェントのセッションを開き直してサーバーを起動し直す。

### Claude Codeに登録する

山括弧の値をこの端末の絶対パスに置き換える。`--scope user`で全プロジェクトから使える。

```sh
claude mcp add --scope user context-hub -- node "<リポジトリの絶対パス>/packages/mcp-server/dist/index.js" --config "<設定ファイルの絶対パス>"
```

読取ツールだけを確認なしで使わせる場合は、`~/.claude/settings.json`の`permissions.allow`に加える。書込ツールは加えず、呼び出しのたびに確認を出す。

```json
{
  "permissions": {
    "allow": [
      "mcp__context-hub__contexthub_resume",
      "mcp__context-hub__contexthub_context",
      "mcp__context-hub__contexthub_find",
      "mcp__context-hub__contexthub_policies",
      "mcp__context-hub__contexthub_decisions",
      "mcp__context-hub__contexthub_pending",
      "mcp__context-hub__contexthub_today",
      "mcp__context-hub__contexthub_item",
      "mcp__context-hub__contexthub_delegated",
      "mcp__context-hub__contexthub_day",
      "mcp__context-hub__contexthub_period",
      "mcp__context-hub__contexthub_links"
    ]
  }
}
```

### Codexに登録する

`~/.codex/config.toml`に加える。`default_tools_approval_mode = "writes"`は、読取専用の印（`readOnlyHint`）がないツールだけ確認を出す設定で、このサーバーでは書込ツールだけが確認の対象になる。

```toml
[mcp_servers.context-hub]
command = "node"
args = ["<リポジトリの絶対パス>/packages/mcp-server/dist/index.js", "--config", "<設定ファイルの絶対パス>"]
default_tools_approval_mode = "writes"

[mcp_servers.context-hub.tools.contexthub_save_work_summary]
approval_mode = "prompt"

[mcp_servers.context-hub.tools.contexthub_save_reference]
approval_mode = "prompt"

[mcp_servers.context-hub.tools.contexthub_ask_owner]
approval_mode = "prompt"
```

`codex mcp add context-hub -- node "<リポジトリの絶対パス>/packages/mcp-server/dist/index.js" --config "<設定ファイルの絶対パス>"`でも登録できる。承認の設定は上のように`config.toml`へ書く。

### 決まった頼み方をコマンドから選ぶ

サーバーは、よく使う頼み方をMCPの「プロンプト」として4つ出す。Claude Codeでは、`/`に続けてサーバー名と名前を打つとスラッシュコマンドとして選べる（登録名が`context-hub`なら`/mcp__context-hub__start`。`/`の後に`start`のように打って絞り込める）。

| 名前 | 引数 | すること |
|---|---|---|
| `start` | `project` | 有効方針・現在地・次の一手・最近決めたことを読み、何から手を付けるかを3行で示して止まる |
| `wrap-up` | `project`・`preview` | このセッションの作業要約を[決まった形](handoff-summary.md)で作り、取り組んだ項目を名指しして保存する。`preview`に`yes`を渡すと、保存の前に本文を見せて返事を待つ |
| `delegated` | `project` | 「AIに任せる」にした項目と、質問への答えを一覧にし、どれを始めるかを聞く。接続しているAI宛てと、相手を決めていない項目に絞る |
| `today` | `project` | 今日の見通しを読み、期日の近いもの・進めているもの・確かめる連絡待ちを短くまとめる |

- 引数はどれも省ける。`start`・`wrap-up`のプロジェクトは、省くと作業フォルダーの対応から決まる。`delegated`・`today`は省くとすべての置き場を見る。引数を順番に渡すクライアントで`preview`だけを渡すときは、`project`を`-`にする（`/mcp__context-hub__wrap-up - yes`）。
- プロンプトが返すのは手順の文だけで、記録の本文は含まない。記録はAIがツールで読み、これまでどおり伏せ字を通る。
- `wrap-up`を本人が選んだことは、保存を頼んだこととして扱う。書込ツールの確認は、これまでどおり呼び出しのたびに出る。
- 要約の書き方の文は`packages/mcp-server/src/prompts.ts`と[作業要約の形式](handoff-summary.md)の両方にある。食い違うとテスト（`packages/mcp-server/test/prompts.test.ts`）が落ちる。

CodexがMCPのプロンプトをコマンドとして出すかは確認できていない（2026-12-26時点。要望は[openai/codex#8342](https://github.com/openai/codex/issues/8342)）。出ないクライアントでは、次の短い文で同じことを頼める。

```text
ContextHubの方針と現在地を読み、何から手を付けるかを3行で示して止まってください。
今回の作業要約を、取り組んだ項目を名指ししてContextHubへ保存してください。
ContextHubで私がAIに任せた項目と質問への答えを確かめ、どれを始めるか聞いてください。
ContextHubで今日の見通しを短くまとめてください。
```

### 使い方

本人が今日選んだものを尋ねられたら、Vaultを読める場合は`HOME.md`の「今日やること（本人が選択）」を確認する。共有した項目だけが載る。`contexthub_today`で分かる期日や取りかかり中の項目から、本人の選択を推測しない。

「ContextHubで今のプロジェクトの現在地と方針を確認して」のように頼むと、エージェントは`contexthub_policies`と`contexthub_resume`を呼ぶ。「今日が期日のものや取りかかり中のものを確かめて」なら`contexthub_today`、「この次の一手の手順と資料を見て」なら`contexthub_item`、「昨日どこまでやったか」なら`contexthub_day`を呼ぶ。作業の終わりに「今回の作業結果をContextHubへ保存して」と頼むと、[作業要約の形式](handoff-summary.md)で`contexthub_save_work_summary`を呼ぶ。ツール名（`codex`・`claude-code`）は接続しているクライアントから決まり、プロジェクトは指定か作業フォルダーの対応から決まる（決まらなければ未指定で保存し、整理で判断する）。作業の前に`contexthub_today`・`contexthub_item`で取り組む項目のキーを確かめていれば、保存のときに`items`で名指しして添える（終えたと思う項目には本文からの引用を付ける）。添えた項目は項目の経緯に残り、終えたと思う項目は本人が確かめる「片付いたかも」に出る。完了の報告ではない（[作業したAIが進めた項目を添える](../work-records.md#作業したaiが進めた項目を添える)）。

## 資料として保存する

本人が「この週報を資料として保存して」と依頼し、端末側にも資料保存を許可する指示が反映されているときだけ、`contexthub_save_reference` を1回使う。自動許可にはしない。MCPを使わない場合は[保存ツール](file-input.md#週報や比較レポートを資料として保存する)の `--kind memo --reference` を使える。

- `text` は必須。`title`（1行100文字以内）、`project`（本人が指定した登録済みのID）、`tool`、`happened_on`（出来事の日付）は任意。`tool` を省くと接続しているクライアントを出典にする。複数のプロジェクトに触れても原文は1件。`project` は作業フォルダーから補わない。
- 既存の記録の変更、添付、調べもの、本人に代わって行動や問いを追加する操作は受け付けない。本文と名前に秘密情報を含めない。
- 返るREQ IDと「端末保存済み（Mini未受領）」を控える。Miniが受け付けた後は資料と検索から読める。整理用のAIに送らず、行動・問いの提案、現在地の下書きは作らない。作業報告には `contexthub_save_work_summary` を使う。
- 本体・ツールや端末の指示が未対応なら、通常メモや作業報告として送らずに止める。結果不明時は再送せず、[受付ファイルと処理記録を照合する](file-input.md)。

## 結果を保存する

MCPを使わない場合、「今回の作業結果をContextHubへ保存して」と依頼すれば、AIは共通AGENTS.mdのコマンドでInputへ新しい作業要約を保存する。通常の参照だけで保存を指示しなかった場合は、Vaultを変更しない。Codexでは`--tool codex`、Claude Codeでは`--tool claude-code`を使う。

返されたREQ IDと「端末保存済み」を確認し、同期後にHOMEでMiniの受領・整理状況を見る。毎時・limit 2で定期処理を設定した場合は、AI整理・回復・再関連付けを合計最大2件ずつ扱う。実際の間隔と上限は導入時の設定を確認する。端末がオフラインなら同期再開後の処理になる。通常の保存のために、AIから追加のorganize/cycleやジョブ操作を実行しない。

Nodeや保存ツールが使えない場合は、生成された短い作業要約を本人がアプリで保存できる。訂正・承認・却下は本人操作を使う。

## 選択肢を選んで記録・壁打ちする

「選んで深掘りで今日の作業を記録したい」「質問に答えてまとめたい」のように頼むと、AIが問いと選択肢を1問ずつ出し、本人は選ぶだけで記録・壁打ち・アイデア出しを進められる。手順は[選んで深掘り](guided-capture.md)にある。Claude Codeでは、Vaultに `.claude/skills/guided-capture/` を置くと `/guided-capture 記録 <プロジェクトID>` でも始められ、問いは選択式の画面で出る。まとめは本人が確認してから、メモとしてInputへ保存する。

## 公式仕様

- [CodexのAGENTS.md探索](https://learn.chatgpt.com/docs/agent-configuration/agents-md)
- [Claude Codeの共通指示・import](https://code.claude.com/docs/en/memory#share-one-file-with-other-coding-tools)
- [Claude CodeのMCP](https://code.claude.com/docs/en/mcp)
- [CodexのMCP](https://developers.openai.com/codex/mcp)
