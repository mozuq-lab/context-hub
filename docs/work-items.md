# 本人の項目とAIの提案を分けて試す

従来のHOME・NOWや旧アプリのデータをそのまま使いながら、比較用の別経路で本人の行動と問いを扱えます。新経路で確定した項目は旧アプリの一覧には反映されません。一時Vaultで検証してください。

## 本人の受付

端末は `intake-features.json` の `operations` に `work-change` があり、`work.version` が1で `work.comparison` が真、かつ `work.actions` に操作名があるときだけ比較用の操作を送ります。未対応なら本人の下書きを手元に残します。通常メモへの変換、AIによる代理送信は禁止です。

既存の受付の共通欄に `operation: work-change`、`version: 1`、`confirmed: true` を付けます。本文は本人が確認した1操作分のJSONです。例えば所属未定の問いの登録は次の形です。

```json
{"action":"create","kind":"question","project_id":null,"text":"展示は何時に始めるか"}
```

| 操作 | 主な欄と結果 |
|---|---|
| create | kind は task または question。project_id は主担当1件か null。text は本人の文。任意の source_ref で資料の一部にも結び付けられる |
| accept | candidate_id、revision_id（根拠の版）、expected_revision（初回0）、project_id。採用前に kind と text を変更可。create と同様に today に業務日を指定すれば確定と今日への追加が一体になる |
| link | 同じ候補の3欄と item_id、expected_item_revision。既存の項目に出典を追加 |
| dismiss / restore | 候補の3欄を指定して見送り・復帰。読み取りの変更を戻す場合も現行の根拠を検査 |
| edit | item_id と expected_revision で本人の文、所属、印、期日、定例、前提、連絡待ち、委任先、節目、選択肢、補足を更新 |
| select / unselect | 同じ対象と版、day を指定。select は after で直前のIDを指定（null は先頭、省略は末尾）。keep で翌日も選択。未完了で未選択の持ち越しは別枠 |

業務日は本体のタイムゾーンと日付の区切りに従います。端末内だけの選択は送らず、受領後に端末で処理します。共有分は32 KiBを超えると操作全体を拒否します。今日への追加を外す場合は本人に確認し、新しい受付IDで送ります。

受領記録の `result.work` は本人項目ID（WI-）、版、該当時は候補ID（CA-）と返事の版、同じ結果への重複操作かを返します。比較用の拒否は `90_system/work/refusals/<request_id>.json` を読み、request_hash を依頼のバイト列と照合します。旧端末用の拒否理由とは別経路です。code は表示用の文、reason.code は `work-change`、reason.cause は missing（対象なし）、conflict（版の競合）、source（出典変更）、state（状態不一致）、changed（採用後の変更）、capacity（容量不足）、invalid（形式不正）です。入力を保持し、最新版を読み直して本人に確認します。

## 保存と照合

- Miniは書き込みロック下で受付IDごとの変更と結果を `90_system/work/commits/REQ-….json` に一度だけ確定します。連番と前の記録のハッシュを照合し、受領前に確認した末尾を `90_system/work/head.json` に控えます。控えの更新前に止まっても同じ受付IDと内容で再開できます。受領記録や一覧だけで正本を復元しないでください。
- 出典は起点 input_id、版 revision、改行をLFにした原文上のUnicodeコードポイント位置 start 以上 end 未満です。同じ位置・種類の根拠に対する返事は見出しや所属の変更に依存しません。訂正後の一意の引用は引き継ぎ、不確かな差分は「読み取りの変更」に分けます。本人の文や印は上書きしません。
- 旧形式は読み取りのみです。直接登録した行動・問いは明示された移動・引き取り関係を使って起点から比較用IDを求めます。64桁キーが一意なら `workByLegacyKey` で参照できます。本人の印だけがあるものや結論のない旧判断は別に残します。既存キー、元メモ、旧形式の印や解決記録を書き換えません。

## 完了・終了・決定

行動の完了と問いの終了は、履歴にそれぞれ1行残ります。結論を確定した場合は、問いの終了を含めて履歴に1行だけ残り、決定の一覧から同じ判断をたどれます。AIへの相談や選択肢の保存では決定は増えません。

| 操作 | 対象と結果 |
|---|---|
| complete / reopen | 未完了の行動を完了、または完了した行動を再開。定例は due で指定した回を完了し次の回へ。今日の再選択は別操作 |
| hold / resume | 問いを保留、または再開。任意の review_on は通知用。期日は維持 |
| close / reopen | 問いを結論なしで閉じる、または再開 |
| decide | 検討中・保留中・結論なしで閉じた問いに conclusion を記録。理由 reason、見送った案 alternatives、見直す日 review_on は任意 |
| record_decision | 問いを作らず project_id と conclusion を記録。任意の出典 source_ref と decide と同じ補足欄を指定可 |
| reconsider | 有効な decision_id（WD-）から問いを1件だけ開く。text は任意。結論なしで閉じても元の決定を維持 |
| withdraw | 有効な決定を撤回。開いていた再検討は独立した問いとして残る。過去の結論は自動復帰しない |
| undo_accept | candidate_id、revision_id、返事の expected_revision と項目の expected_item_revision を照合。未変更の採用と同時に付けた今日の選択を取り消す。関連付けの場合は追加した出典だけを外す |

項目の操作には item_id と expected_revision が必要です。決定の系列（WS-）は有効な結論を head_id で1件だけ指します。再検討・撤回とその系列の問いの状態を変える操作には expected_series_revision も指定します。開いた問いがあるときの撤回は expected_item_revision も必要です。再検討の基準 base_decision_id が変わったら、以前の問いを再開したり古い結論を反映したりできません。

受領結果の decision_id、series_id、series_revision を保管してください。受領済みの同じ依頼は同じ結果を返します。競合時は本人の入力を手元に残し、現行の結論を確認してから新しい操作にします。旧版の行動・判断は比較表示で参照でき、変更は引き続き従来の経路で行います。
