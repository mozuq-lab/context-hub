# 過去の読み取りを調べる、後日まとめて再整理する

[本人の項目](work-items.md)を使い始めるとき、過去分の再整理は不要です。必要になった範囲だけを本人が選びます。ここで変更できるのは未確認の候補の読み取りです。本人の行動・問い・決定・採用・却下・完了・今日の選択や、原文と元の整理結果は保持します。

## 検索と事前確認

次は合成データを入れたテスト用の設定で、所属未定のメモを対象にする例です。期間は入力のあった業務日で、両端を含みます。所属が決まっている場合は `_unassigned` を進行中のプロジェクトのIDに替えます。現在使える用途は `memo`、規則版は `1` です。

```bash
scope=(--from 2026-01-01 --to 2026-01-07 --project _unassigned --purpose memo --rules 1 --mode recount)
ctx work-reread history "${scope[@]}" --query 看板
ctx work-reread preview "${scope[@]}" --limit 3
```

- `history` は当初の整理結果から、原文の場所が確かめられる事実の読み取りや未確認の提案を検索します。「以前の問いの候補」の件数は `questions` です。1件ずつ閉じる必要はありません。引用を含む出力は本人の端末で確認し、公開ログには貼りません。
- `preview` は保存やモデル送信を行いません。対象数 `eligible`、対象例 `examples`、理由別の除外数 `excluded`、保存済み件数 `ready`、費用の目安 `estimate` を確認します。候補全体の差分 `difference` と、回答済みの根拠と重なる読み取りの変更 `changes` は件数と追加・削除の例を示します。再抽出の未処理分はモデルが応答してから差分が分かります。
- 本人が書いたと確認でき、指定先に明示的に属する整理済みのメモだけを対象にします。所属未定でも関連先の候補があるもの、資料専用・添付・AI報告・読み取り除外・訂正待ち・秘密情報や登録済みの相手を含むものなどは対象外です。以前の形式で位置を一意に確かめられない要約も候補にはできません。
- 秘密情報の検査規則が未着のときは停止します。`blocked` が真の場合、受付の未処理分や移行の準備・一時停止の状態を確認します。同期と受付、画面の切り替えが済んでから再度確認します。

## 比較用に処理する

`recount` は既存の読み取りだけを使い、モデルを呼びません。以下の `確認値` は直前の出力の `check` にそれぞれ置き換えます。同じ範囲、方法、単価、件数上限を使います。

```bash
ctx work-reread run "${scope[@]}" --limit 3 --check 確認値 --confirm
ctx work-reread resume "${scope[@]}" --limit 3 --check 確認値 --confirm
```

1回に処理する件数は `--limit` で指定できます。省略すると通常の整理の上限を使います。残りがあるときだけ `resume` します。中断した場合は `preview` をやり直します。原文の版と規則版、読み取り方法、元の整理や所属などが同じなら、途中まで保存した成功分を再利用します。本人の操作が増えたときは最新の回答を照合した差分をもう一度確認します。

### モデルで再抽出する場合だけ

`--mode recount` を `--mode extract` に替えます。実モデルでは事前に料金を調べ、1回あたりの見積額を円で `--unit-yen` に指定します。以下は単価を仮に2円として、送信前に見積もるだけの例です。

```bash
ctx work-reread preview --from 2026-01-01 --to 2026-01-07 --project _unassigned --purpose memo --rules 1 --mode extract --unit-yen 2 --limit 3
```

送信先・モデル、残りの呼び出し数 `calls`、入力の文字数 `prompt_chars`、残り全体の見積額 `estimated_yen`、今回分の `batch_calls` と `batch_yen` を確認します。単価は本人の見積もりで、実際の料金は変わります。送信後に応答の保存に失敗した分は再開時に再度課金される可能性があります。

対象メモの最新版の本文が送信されます。検出規則だけですべての機密を判別することはできません。本人が送信範囲と費用を了承した場合だけ、同じ条件で `run` または `resume` に `--check` と `--confirm` に加えて `--allow-paid` を付けます。

## 差分を適用する、前の読み取りに戻す

比較用の記録は `90_system/work/reread/staged/` に保存され、明示的に適用するまで日常の候補に混ぜません。対象を処理し終えたら `preview` で差分と理由を確認します。適用できるときだけ表示される `apply_check` を使います。

```bash
ctx work-reread apply "${scope[@]}" --limit 3 --check 適用確認値 --confirm
ctx work-reread preview "${scope[@]}" --limit 3
```

適用後の結果を戻すときは、直近に適用した範囲と方法を指定し、`rollback_difference` を確認して `rollback_check` を使います。

```bash
ctx work-reread rollback "${scope[@]}" --limit 3 --check 切り戻し確認値 --confirm
```

完成した読み取りを `90_system/work/reread/versions/` に残し、`current.json` で参照先を切り替えます。切り替え後に画面の更新で止まった場合は、`preview` で世代 `generation` を確認し、`ctx work --refresh` で一覧を再構築します。切り戻しても新しい本人操作は残ります。古いバックアップを上書き復元しないでください。
