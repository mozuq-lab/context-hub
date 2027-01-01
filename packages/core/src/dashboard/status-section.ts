import { readWorkRefusal } from '../work/refusals.js';
import { autoRetryDue,autoRetryPlanned,ORGANIZE_AUTO_RETRY_HOURS,pendingOrganizeRetries,readOrganizeRetries } from '../organize-retries.js';
import { readOrganizeSkipState } from '../organize-skips.js';
import { hash } from '../storage.js';
import { actionName } from '../actions.js';
import { decodeIntake } from '../intake-format.js';
import { correctionNotice,type EffectiveInput } from '../effective-inputs.js';
import { intakePaths,intakeErrorSchema,isIntakeRefusal,type readIntakeReceipts } from '../intake.js';
import { vaultUsage,usageNoticeable,usageLine } from '../vault-usage.js';
import type { readReceipts } from '../views.js';
import type { Vault } from '../storage.js';
import type { HubConfig } from '../types.js';
import { plain } from './shared.js';
/** HOMEの「受領と整理状況」に並べる、通常の状態（受領済み・整理済み）の行の上限。全件はアプリの受付状況で確認する。 */
const STATUS_ROWS=5;
/** 通常の状態（受領済み・整理済み）の行は新しい順にSTATUS_ROWS件までにし、残りを件数の1行にまとめる。並びは元の順を保つ。 */
function recentRoutine(rows:{row:string;routine:boolean;at:number}[],label:string):string[]{
 const keep=new Set(rows.map((r,i)=>({r,i})).filter(x=>x.r.routine).sort((a,b)=>b.r.at-a.r.at||b.i-a.i).slice(0,STATUS_ROWS).map(x=>x.i));
 const shown=rows.filter((r,i)=>!r.routine||keep.has(i)).map(r=>r.row),omitted=rows.length-shown.length;
 return omitted?[...shown,`- ほかに${label}${omitted}件（古い順に省略しています）`]:shown;
}
/** HOMEの「受領と整理状況」の欄の、件数の1行・行の一覧・Vaultの使用量の見通し。 */
export async function receiptStatus(config:HubConfig,vault:Vault,{clock,acks,receipts,effective}:{clock:Date;acks:Awaited<ReturnType<typeof readIntakeReceipts>>;receipts:Awaited<ReturnType<typeof readReceipts>>;effective:EffectiveInput[]}){
 // 受領と整理状況は、対応が要るもの（受付待ち・内容変更・整理待ち・整理失敗）を全件、受領済み・整理済みは新しい順にSTATUS_ROWS件まで並べ、残りは件数で示す。
 const statuses:string[]=[],acksByPath=new Map(acks.map(a=>[a.path,a])),receiptsById=new Map(receipts.map(r=>[r.input_id,r]));
 const intakeRows:{row:string;routine:boolean;at:number}[]=[];
 // 理由付きで断った依頼（今の内容への答え）は受付待ちではない。受領済みと同じく直近の分だけ並べる。
 const refusals=new Map<string,{file_hash:string;updated_at:string}>();
 for(const path of await vault.files('90_system/intake-errors'))if(path.endsWith('.json'))try{const e=intakeErrorSchema.parse(JSON.parse((await vault.read(path))!));if(isIntakeRefusal(e))refusals.set(e.path,e);}catch{/* 不正な記録は「失敗と競合」に示す。 */}
 for(const path of await intakePaths(vault)){
  const ack=acksByPath.get(path),work=ack?undefined:await readWorkRefusal(vault,path).catch(()=>undefined);
  const refusal=ack?undefined:work?{file_hash:work.request_hash,updated_at:work.updated_at}:refusals.get(path);let changed=false,refused=false;
  if(ack||refusal)try{const bytes=await vault.readBytes(path,config.capture.maxInputChars*4+8192),current=bytes?hash(decodeIntake(bytes)):undefined;changed=!!ack&&current!==ack.request_hash;refused=!!refusal&&current===refusal.file_hash;}catch{changed=!!ack;}
  intakeRows.push({row:`- [${plain(path.slice(6,-3))}](${path}): ${ack?changed?'内容変更・旧内容の受領（現在のファイルは未受理）':'Mac mini受領済み':refused&&work?'比較用の操作を断りました。'+work.code:refused?'断った依頼（理由はアプリの依頼の結果で確認できます）':'受付待ち（同期と受付の完了は未確認）'}${ack&&'path'in ack.result?' / ['+ack.result.inputId+']('+ack.result.path+')':''}`,routine:(!!ack&&!changed)||refused,at:ack?Date.parse(ack.received_at):refused?Date.parse(refusal!.updated_at):0});
 }
 statuses.push(...recentRoutine(intakeRows,'Mac mini受領済み・断った依頼'));
 // 本人が直接追加した行動はモデルで整理しないため、整理待ちに数えない。
 // 本人がやり直しを頼んだ失敗は、次の整理で試すことを示す（記録を読めなければ示さず、doctorで示す）。
 let retrying=new Set<string>();try{retrying=pendingOrganizeRetries((await readOrganizeRetries(vault)).records,receiptsById);}catch{/* 上のとおり。 */}
 // 本人が「読まなくてよい」としたメモは、整理待ち・失敗に数えない。
 const {skipped,reopened}=await readOrganizeSkipState(vault,receiptsById);
 const failure=(id:string)=>{const r=receiptsById.get(id)!;return retrying.has(id)?'整理失敗（やり直しを頼まれています。次の整理で試します）':reopened.has(id)||autoRetryDue(r,config.organize.maxAttempts,clock)?'整理失敗（次の整理でやり直します）':autoRetryPlanned(r,config.organize.maxAttempts)?`整理失敗（${ORGANIZE_AUTO_RETRY_HOURS}時間ほどたったら、自動で1回やり直します）`:'整理失敗';};
 const inputRows=effective.map(unit=>{const skip=skipped.has(unit.chain.latest.id),latest=receiptsById.get(unit.chain.latest.id),action=unit.chain.root.kind==='action';return{row:`- [${unit.chain.root.id}](${unit.chain.root.path}): ${action?`${actionName(unit.chain.root)}（整理しません）`:latest?.status==='organized'?'整理済み':skip?'読まないメモ（本人が「読まなくてよい」としました）':latest?.status==='failed'?failure(unit.chain.latest.id):'整理待ち'}${unit.chain.revisions.length?' / '+correctionNotice(unit):''}`,routine:action||skip||latest?.status==='organized',at:Date.parse(unit.chain.root.received_at)};});
 statuses.push(...recentRoutine(inputRows,'整理済み'));
 // 件数は1行にまとめて先に示す。行の一覧は対応が要るものと直近の分だけにし、全件はアプリの受付状況に任せる。
 const waitingIntake=intakeRows.filter(r=>!r.routine).length,failedInputs=effective.filter(u=>receiptsById.get(u.chain.latest.id)?.status==='failed'&&!skipped.has(u.chain.latest.id)).length,waitingInputs=inputRows.filter(r=>!r.routine).length-failedInputs;
 const statusSummary=intakeRows.length||inputRows.length?`受付ファイル ${intakeRows.length}件（受付待ち・内容変更 ${waitingIntake}件） / 入力 ${inputRows.length}件（整理待ち ${waitingInputs}件・整理失敗 ${failedInputs}件）。受領済み・断った依頼・整理済みは新しい${STATUS_ROWS}件ずつを並べます。全件はアプリの「受付状況」で確認できます。\n`:'';
 // アプリの読取の上限に近づいているとき（件数か大きさが上限の半分を超えたか、このままで180日のうちに件数の上限に達しそう）だけ、見通しと片付け方を示す。
 let usageNote='';
 try{const usage=await vaultUsage(config,clock);if(usageNoticeable(usage))usageNote=`${usageLine(usage)}。${config.intake?.archiveAfterDays?`受け付けてから${config.intake.archiveAfterDays}日を過ぎた依頼は、cycleが受付の月ごとにまとめます（確かめた復元点が新しいときだけ）。`:'受け付けた古い依頼は`ctx intake archive`でまとめられます（設定の`intake.archiveAfterDays`で自動にできます）。'}\n`;}catch{/* 数えられなくてもHOMEは作る。 */}
 return{statuses,statusSummary,usageNote};
}
