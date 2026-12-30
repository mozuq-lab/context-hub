import { NO_AREA_LABEL,orderAreas } from '../areas.js';
import { PROGRESS_LIMIT,progressDetail } from '../item-progress.js';
import { waitingDays } from '../item-waits.js';
import { scheduleBucketLabels } from '../item-schedules.js';
import { crowdedSection } from '../item-load.js';
import type { HubConfig } from '../types.js';
import { BLOCKED_ROWS,DELEGATED_ROWS,NEXT_PER_PROJECT,PROMISE_ROWS,WAITING_ROWS,plain } from './shared.js';
import { delegationMoved,delegationStale } from '../item-delegations.js';
import { questionWaiting } from '../item-questions.js';
import { PROMISE_UNDATED_DAYS } from '../item-promises.js';
import type { NextItems } from './next-items.js';

/** 連絡待ちの相手・頼んだ日からの日数・日付。personalがfalseなら相手の名前を出さない（HOMEとアプリの外へ渡すとき）。 */
export const waitLabel=(w:{since:string;who?:string},dates:string,today:string,personal=true)=>`${personal&&w.who?`相手: ${plain(w.who)}・`:''}${w.since}から${waitingDays(w.since,today)}日${dates?`・${dates}`:''}`;
type Dated = NextItems['dated'][number];
/**
 * 期日の欄の見出しと行。「必ず」の期限切れ・今日を先頭に出し、「期限切れ」「今日」「7日以内」が続く。
 * 「目安」の期限切れは行を並べず、件数と最も古い期日の1行にまとめる（付け直すか期日を外すかを決めてもらう）。
 */
export function datedBuckets(datedRows:Dated[]):string{
 const firm=datedRows.filter(x=>x.bucket==='firm'),soft=datedRows.filter(x=>x.bucket==='soft-late');
 const firmPart=firm.length?`\n### 必ず（${firm.length}件）\n人や外部と約束した、期限切れか今日が期日の項目です。\n${firm.map(x=>x.row).join('\n')}\n`:'';
 const oldest=soft.map(x=>x.due).sort()[0];
 const softPart=soft.length?`\n### 目安を過ぎた項目（${soft.length}件）\n- 自分で決めた目安の日を過ぎた項目が${soft.length}件あります（最も古い目安 ${oldest}）。付け直す・期日を外す・いつかやるへ移すを、アプリの期日の欄で選んでください（CLIでは付け直す・外すは\`ctx item schedule\`、移すは\`ctx item someday\`）。項目はNOWの期日の表示で確かめられます。\n`:'';
 return firmPart+(['overdue','today','week'] as const).map(b=>{const r=datedRows.filter(x=>x.bucket===b);return r.length?`\n### ${scheduleBucketLabels[b]}（${r.length}件）\n${r.map(x=>x.row).join('\n')}\n`:'';}).join('')+softPart;
}
/**
 * 「次の一手」の先頭に置く確認の欄（AIからの質問・取りかかり中・AIに任せた・動けるようになった項目・連絡待ちの確認）と、期日の並び。
 * personalがfalseなら、取りかかり中のひとことと連絡待ちの相手の名前を出さない（AIに任せるときのひとことは、本人がAIへ書いたものなので出す）。
 */
function parts(s:NextItems,personal:boolean){
 const {today,dated,waiting,ready,progressing,resting,routines,orphaned}=s,replied=repliedKeys(s);
 // 日付を使っていない間は、これまでと同じ見出し・本文にする。
 const order={firm:0,overdue:1,today:2,week:3,'soft-late':4} as const,datedRows=dated.sort((a,b)=>order[a.bucket]-order[b.bucket]||a.due.localeCompare(b.due)||a.id.localeCompare(b.id));
 const usesDates=dated.length>0||resting>0||routines.length>0||orphaned.length>0||s.load.days.some(d=>d.crowded);
 // 頼んだ日の古い順（同じ日は置き場の順）。
 const waitingRows=waiting.sort((a,b)=>a.since.localeCompare(b.since)||a.id.localeCompare(b.id)),checks=waitingRows.filter(w=>w.check&&!replied.has(`${w.id}\n${w.key}`));
 const waitCheckPart=checks.length?`### 連絡待ちの確認（${checks.length}件）\n見直す日が来た連絡待ちです。返事が来ていれば印を外すか完了にし、まだなら催促して見直す日を付け直してください。\n${checks.map(w=>`- ${w.place} 連絡待ちの確認: ${w.text}（${waitLabel(w,w.dates,today,personal)}）`).join('\n')}\n`:'';
 // 先に済ませることがすべて片付いた項目。プロジェクトの最近動いた順。
 const readyRows=ready.sort((a,b)=>b.at-a.at||a.id.localeCompare(b.id)).map(x=>x.row);
 const readyPart=readyRows.length?`### 動けるようになった項目（${readyRows.length}件）\n先に済ませることが片付いた項目です。取りかかって完了にするか、アプリで「先に済ませること」を外すと、ふつうの次の一手に戻ります。\n${readyRows.join('\n')}\n`:'';
 // 取りかかり中は、最近更新した順（同じ日は置き場の順）。印を付けた本人が戻ってくる場所なので、確認の欄より前に置く。
 const progressRows=progressing.sort((a,b)=>b.updated.localeCompare(a.updated)||a.id.localeCompare(b.id)).map(p=>`- ${p.place} ${p.text}（${progressDetail({...p.progress,note:!personal||p.progress.note===undefined?undefined:plain(p.progress.note)},today)}${p.dates?`・${p.dates}`:''}）`);
 const progressPart=progressRows.length?`### 取りかかり中（${progressRows.length}件）\n本人が取りかかり中の印を付けた次の一手です。どこまで進んだかはアプリで書き直せます。済んだら完了にしてください。${progressRows.length>PROGRESS_LIMIT?`\n取りかかり中が${PROGRESS_LIMIT}件を超えています。手を止めている項目は印を外すと、今進めている項目が見つけやすくなります。`:''}\n${progressRows.join('\n')}\n`:'';
 // AIに任せた項目は、任せた日の古い順（同じ日は置き場の順）。最後に動いた日は、任せた日と作業したAIが作業要約で名指しした日の新しいほう。
 const delegatedRows=delegated(s).map(d=>{const moved=delegationMoved(d.delegation,d),stale=delegationStale(d.delegation,d,today);return`- ${d.place} ${d.text}（${[d.delegation.to?`相手: ${plain(d.delegation.to)}`:'',`${d.delegation.since}から`,d.worked&&d.worked>=d.delegation.since?`最後に動いた日 ${d.worked}`:'',questionWaiting(d)?'あなたの答え待ち':'',stale?`${waitingDays(moved,today)}日動きなし`:'',d.dates,d.delegation.note?`ひとこと: ${plain(d.delegation.note)}`:''].filter(Boolean).join('・')}）`;});
 const delegatedPart=delegatedRows.length?`### AIに任せた（${delegatedRows.length}件）\n本人がAIエージェントに任せた項目です。エージェントはMCPの\`contexthub_delegated\`（\`ctx item delegated\`）で一覧を受け取り、作業要約で項目を名指しすると最後に動いた日が残ります。自分でやるときは印を外してください。\n${delegatedRows.slice(0,DELEGATED_ROWS).join('\n')}${delegatedRows.length>DELEGATED_ROWS?`\n- ほか${delegatedRows.length-DELEGATED_ROWS}件はアプリか\`ctx item delegated\`で確認`:''}\n`:'';
 // 任されたAIからの質問は、答えるまでAIが進めないので先頭に置く（聞いた日の古い順）。
 const questionRows=[...delegated(s),...s.pausedQuestions].filter(questionWaiting).sort((a,b)=>a.question.asked_on.localeCompare(b.question.asked_on)).map(d=>`- ${d.place} ${d.text}（${[d.question.by??(d.delegation.to?plain(d.delegation.to):''),`${d.question.asked_on}に質問`].filter(Boolean).join('・')}）\n  - 質問: ${plain(d.question.text)}${d.question.choices?`（候補: ${d.question.choices.map(plain).join(' / ')}）`:''}`);
 const questionPart=questionRows.length?`### AIからの質問（${questionRows.length}件）\n任せた項目について、AIがあなたに聞いています。アプリか\`ctx item answer\`で答えると、AIが次に一覧を読んだときに受け取ります。答えなくてよければ取り下げてください。\n${questionRows.slice(0,DELEGATED_ROWS).join('\n')}${questionRows.length>DELEGATED_ROWS?`\n- ほか${questionRows.length-DELEGATED_ROWS}件はアプリか\`ctx item delegated\`で確認`:''}\n`:'';
 const checkPart=[questionPart,progressPart,delegatedPart,readyPart,waitCheckPart].filter(Boolean).join('\n');
 return{datedRows,usesDates,waitingRows,checkPart};
}
/** AIに任せた項目を、任せた日の古い順（同じ日は置き場の順）に並べる。 */
const delegated=(s:NextItems)=>[...s.delegated].sort((a,b)=>a.since.localeCompare(b.since)||a.id.localeCompare(b.id));
/** 頼まれたことの相手（登録した人は名前、登録していない相手はその名前）。 */
const promiseFrom=(p:{person?:string;who?:string},names:ReadonlyMap<string,string>)=>p.person!==undefined?names.get(p.person)??p.person:p.who??'';
/**
 * HOMEの「頼まれたこと」の欄。印を付けた項目がなければ空文字。期日（返すと言った日）を過ぎたものを先頭に、次に期日の近い順、期日のないものは頼まれた日の古い順。
 * 期日のないまま頼まれてから日がたったものは、日数を添える（週次レビューで期日を付けるか外すかを決める）。
 */
export function promisedSection(s:NextItems):string{
 const {today,promised,personNames}=s;
 if(!promised.length)return'';
 const rows=[...promised].sort((a,b)=>Number(b.due!==null&&b.due<today)-Number(a.due!==null&&a.due<today)||(a.due??'9999').localeCompare(b.due??'9999')||a.since.localeCompare(b.since)||a.id.localeCompare(b.id));
 const overdue=rows.filter(p=>p.due!==null&&p.due<today).length;
 const line=(p:typeof rows[number])=>{const from=promiseFrom(p.promise,personNames),days=waitingDays(p.since,today);return`- ${p.due!==null&&p.due<today?'期日切れ: ':''}${p.place} ${p.text}（${[from?`相手: ${plain(from)}`:'',`${p.since}から${days}日`,p.dates,p.due===null&&days>=PROMISE_UNDATED_DAYS?'期日なし':''].filter(Boolean).join('・')}）`;};
 return`## 頼まれたこと（${rows.length}件）\n人から頼まれて、自分が返すものとして本人が印を付けた項目です（連絡待ちの逆向き）。${overdue?`期日を過ぎたもの${overdue}件を先頭に、`:''}期日の近い順に${rows.length>PROMISE_ROWS?`${PROMISE_ROWS}件を`:''}並べます。返したら完了にしてください。返すと言った日は期日で付けます（アプリか\`ctx item schedule\`）。CLIでは\`ctx item promise\`を使います。\n${rows.slice(0,PROMISE_ROWS).map(line).join('\n')}${rows.length>PROMISE_ROWS?`\n- ほか${rows.length-PROMISE_ROWS}件はアプリで確認`:''}`;
}
/** 取りかかり中・動けるようになった項目・連絡待ちの確認の欄と、期日の欄（期限切れ・今日・7日以内）。HOMEと同じ行で示す。 */
export function todayParts(s:NextItems,{personal=true,scope}:{personal?:boolean;scope?:string}={}):{check:string;dated:string}{
 const {datedRows,checkPart}=parts(s,personal);
 return{check:checkPart,dated:datedBuckets(datedRows)+crowdedSection(s.load,scope===undefined?{}:{scope})};
}
/** HOMEの「次の一手（進行中のプロジェクト）」の欄。載せるものがなければ空文字。 */
export function nextSection(s:NextItems):string{
 const {listed,nextGroups,nextUnread,resting,routines,orphaned,unassignedFront}=s;
 const {datedRows,usesDates,checkPart}=parts(s,true);
 // 最近動いたプロジェクトから順に並べる。
 const nextRows=nextGroups.sort((a,b)=>b.at-a.at||a.id.localeCompare(b.id)).flatMap(g=>g.rows);
 const datedPart=!usesDates?(checkPart?`${checkPart}\n### プロジェクトごと\n`:''):`${checkPart?checkPart+'\n':''}期日・見直す日は本人が付けたものです。アプリの次の一手から付けるか、\`ctx item schedule\`を使ってください。\n${datedBuckets(datedRows)}${crowdedSection(s.load)}\n### プロジェクトごと\n`;
 const restingPart=`${routines.length?`\n\n定例（次の回を待っているもの）: ${routines.length}件（最も近い回は${[...routines].sort()[0]}。期日が来た回だけを上の欄に出します。各NOW・プロジェクト未定の一覧とアプリで確認できます）`:''}${resting?`\n\n見直す日まで休ませている項目: ${resting}件（各NOW・プロジェクト未定の一覧とアプリで確認できます）`:''}${orphaned.length?`\n\n日付を付け直す項目（本文が変わったかNOWから外れたため、日付を移していません。${orphaned.length}件。新しい項目に付け直し、この日付は\`ctx item schedule <project> <key> --clear\`で外してください）:\n${orphaned.join('\n')}`:''}`;
 const text=!listed.some(x=>x.group==='active'||x.group==='stale')&&!unassignedFront.size&&!checkPart?'':`## 次の一手（進行中のプロジェクト）\n${datedPart}${nextRows.length?`プロジェクトごとに${NEXT_PER_PROJECT}件まで載せます。終わった項目はアプリで完了を報告するか、\`ctx item list\`でキーを確認して\`ctx item resolve\`を使ってください。\n${nextRows.join('\n')}`:nextUnread.length?'':usesDates||checkPart?'ほかに期日のない次の一手はありません。':'進行中のプロジェクトに次の一手はありません。'}${nextUnread.length?`${nextRows.length?'\n':''}NOW項目の記録を読めないプロジェクト: ${nextUnread.map(plain).join('、')}（cycleを実行するか、失敗と競合を確認してください）`:''}${restingPart}`;
 return text;
}
/** 「返事が来たかも」の項目（置き場と項目キーの組）。 */
const repliedKeys=(s:NextItems)=>new Set(s.replies.map(r=>`${r.project_id}\n${r.item_key}`));
/**
 * 連絡待ちの「返事が来たかも」の欄（「連絡待ち」の先頭と、今日の見通しに置く）。候補がなければ空文字。
 * personalがfalseなら、相手の名前と抜き書き（名前を含む）を出さない（HOMEとアプリの外へ渡すとき）。
 */
export function waitRepliesPart(s:NextItems,personal=true):string{
 const {today}=s,rows=new Map(s.waiting.map(w=>[`${w.id}\n${w.key}`,w]));
 const lines=s.replies.flatMap(r=>{const w=rows.get(`${r.project_id}\n${r.item_key}`);return w?[`- ${w.place} ${w.text}（${waitLabel(w,'',today,personal)}）← ${r.on}のメモ${personal?`「${plain(r.excerpt)}」`:''} ${r.input_id}`]:[];});
 return lines.length?`### 返事が来たかも（${lines.length}件）\n連絡待ちの${personal?'相手の名前':'相手'}と項目の語が出てくる、頼んだ日より後のメモです（モデルを使わずに拾っているので、外れることがあります）。返事が来ていれば、アプリで「返事が来た」（印を外す）か「返事が来て片付いた」（完了）を、違えば「違う」を選んでください。CLIでは\`ctx item wait --clear\`・\`ctx item resolve\`・\`ctx item wait-reply dismiss\`を使います。\n${lines.join('\n')}\n`:'';
}
/** HOMEの「連絡待ち」の欄。印を付けた項目がなければ空文字。 */
export function waitingSection(s:NextItems):string{
 const {today}=s,{waitingRows}=parts(s,true),replied=repliedKeys(s),isReplied=(w:{id:string;key:string})=>replied.has(`${w.id}\n${w.key}`);
 // 連絡待ちの欄。印を付けた項目がなければ出さない。
 // 見直す日が来たものは「次の一手」の先頭の「連絡待ちの確認」に示し、ここには重ねない（アプリと同じ）。
 // 返事が来たかもしれない項目は、先頭の「返事が来たかも」にだけ示す（見直す日が来ていても、確認の欄には重ねない）。
 const waitingListed=waitingRows.filter(w=>!w.check&&!isReplied(w)),waitingChecked=waitingRows.filter(w=>w.check&&!isReplied(w)).length,repliesPart=waitRepliesPart(s);
 const text=waitingRows.length?`## 連絡待ち（${waitingRows.length}件）\n人に頼んだこと・返事を待っていることとして、本人が印を付けた項目です。「次の一手」の一覧には入れていません。頼んだ日の古い順に${waitingListed.length>WAITING_ROWS?`${WAITING_ROWS}件を`:''}並べます。返事が来たら、アプリで印を外して元の欄へ戻すか、完了にしてください。CLIでは\`ctx item wait\`を使います。${repliesPart?`\n\n${repliesPart}`:''}${waitingListed.length?(repliesPart?'\n### ほかの連絡待ち\n':'\n'):''}${waitingListed.slice(0,WAITING_ROWS).map(w=>`- ${w.place} ${w.text}（${waitLabel(w,w.dates,today)}）`).join('\n')}${waitingListed.length>WAITING_ROWS?`\n- ほか${waitingListed.length-WAITING_ROWS}件（アプリの「次の一手」の「連絡待ち」で確認）`:''}${waitingChecked?`\n- 見直す日が来た${waitingChecked}件は、「次の一手」の先頭の「連絡待ちの確認」に示します。`:''}`:'';
 return text;
}
/** HOMEの「先待ち」の欄。先に済ませることが残っている項目がなければ空文字。 */
export function blockedSection(s:NextItems):string{
 const {blocked}=s;
 // 先待ちの欄。先に済ませることが残っている項目がなければ出さない。
 const blockedRows=blocked.sort((a,b)=>b.at-a.at||a.id.localeCompare(b.id)).map(x=>x.row);
 const text=blockedRows.length?`## 先待ち（${blockedRows.length}件）\n先に済ませることが残っている項目です。「次の一手」の一覧には入れていません。先の項目が片付くと「動けるようになった項目」に移ります。CLIでは\`ctx item after\`を使います。\n${blockedRows.slice(0,BLOCKED_ROWS).join('\n')}${blockedRows.length>BLOCKED_ROWS?`\n- ほか${blockedRows.length-BLOCKED_ROWS}件（アプリの「次の一手」で確認）`:''}`:'';
 return text;
}
/** HOMEの「プロジェクト一覧」「停滞しているプロジェクト」「休止・完了」「統合済み」の欄。 */
export function projectSections(config:HubConfig,s:NextItems):string{
 const {listed,areaMode,areaVocabulary}=s;
 // 進行中は最近動いた順、停滞は長く止まっている順に並べる。
 const group=(name:'active'|'stale'|'inactive'|'merged')=>listed.filter(x=>x.group===name).sort((a,b)=>name==='stale'?a.at-b.at:b.at-a.at).map(x=>x.row);
 // 領域を使っているときは、進行中のプロジェクトを領域ごとの見出しでまとめる（領域の中は最近動いた順）。
 const activeRows=()=>{if(!areaMode)return group('active');const active=listed.filter(x=>x.group==='active');return orderAreas(active.map(x=>x.area),areaVocabulary).flatMap(a=>[`### ${a===undefined?NO_AREA_LABEL:plain(a)}`,...active.filter(x=>x.area===a).sort((x,y)=>y.at-x.at).map(x=>x.row)]);};
 const rows=activeRows(),staleRows=group('stale'),inactiveRows=group('inactive'),mergedRows=group('merged');
 const text=`## プロジェクト一覧\n${rows.join('\n')||(listed.length?'進行中で最近動いたプロジェクトはありません。':'プロジェクトはまだありません。')}${staleRows.length?`\n\n## 停滞しているプロジェクト（${staleRows.length}件）\n最終根拠から${config.retrieve.staleDays}日を超えて新しい入力がなく、その間に項目の完了・定例の完了・現在地の記入もない進行中のプロジェクトです。再開するか、休止・完了にするかを判断してください。\n${staleRows.join('\n')}`:''}${inactiveRows.length?`\n\n## 休止・完了（${inactiveRows.length}件）\n${inactiveRows.join('\n')}`:''}${mergedRows.length?`\n\n## 統合済み（${mergedRows.length}件）\n本人が別のプロジェクトへまとめたプロジェクトです。統合元の入力・完了報告・日付は統合先のものとして読み替えており、原文と記録は動かしていません。取り消すにはアプリのプロジェクト画面か\`ctx project unmerge\`を使います。\n${mergedRows.join('\n')}`:''}`;
 return text;
}
