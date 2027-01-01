import { guardLegacyIntake } from './work/legacy-guard.js';
import { z } from 'zod';
import { WorkError } from './work/model.js';
import { refuseWork,workRefused } from './work/refusals.js';
import { readdir,lstat } from 'node:fs/promises';
import { isDeepStrictEqual } from 'node:util';
import { Vault,hash,LockTimeoutError } from './storage.js';
import { parseIntake,decodeIntake,type IntakeRequest } from './intake-format.js';
import { attachmentTransportPath,ATTACHMENT_TRANSPORT_DIR,transportState } from './attachments.js';
import type { HubConfig } from './types.js';
import { digest,requestIdSchema } from './intake/fields.js';
import { findIntakeOperation } from './intake/operations/index.js';
import { intakeReceiptSchema,type IntakeReceipt } from './intake/receipts.js';
import { intakeErrorSchema,isIntakeRefusal,refusalReason,failureCode,type IntakeReason } from './intake/refusals.js';
import { ackPath,pendingPath,intakePaths } from './intake/paths.js';
import { readIntakeArchive,dropArchivedCopy,type IntakeArchiveIndex } from './intake/archive.js';

// 受付の流れ（一覧・保留・重複・ロック・停止回復・受領記録の書き込み）。依頼の種類ごとの形式と処理は、登録表（intake/operations/）にある。
export { intakeReceiptSchema,type IntakeReceipt } from './intake/receipts.js';
export { INTAKE_FEATURES_PATH,intakeFeatures,writeIntakeFeaturesLocked } from './intake/features.js';
export { intakeErrorSchema,REFUSAL_NOTICE_DAYS,isIntakeRefusal,refusalNoticeVisible,intakeErrorMessage } from './intake/refusals.js';
export { intakePaths } from './intake/paths.js';
export { attachmentTransportNotices } from './intake/attachment-notices.js';
export { archiveIntake,readIntakeArchive,INTAKE_ARCHIVE_DIR,INTAKE_ARCHIVE_BATCH,INTAKE_ARCHIVE_MIN_DAYS,INTAKE_ARCHIVE_DEFAULT_DAYS,type IntakeArchiveResult,type IntakeArchiveOptions } from './intake/archive.js';
export { intakeOperations,intakeOperationNames,findIntakeOperation,type IntakeOperationName } from './intake/operations/index.js';
export type { IntakeOperation,IntakeRunContext } from './intake/operation.js';

export interface IntakeRunResult { accepted:number; rejected:number; deferred:number; deduped:number; conflicts:string[]; requestIds:string[]; dryRun:boolean; /** 別の受付が動いているか受付ロックの残骸があり、依頼を処理せずに保留した。 */ blocked?:true }
const pendingSchema=z.object({schema_version:z.literal(1),request_id:requestIdSchema,request_hash:digest,path:z.string(),raw:z.string()}).strict();
/**
 * 受け付ける前に端末が取り下げた（本人が消した）依頼の失敗か。Input直下の依頼で、ファイルがもうなく、理由付きの拒否でも停止回復中でもないもの。
 * 停止回復の記録が残っている依頼は、ファイルがなくても記録の写しから受付を続けるので、失敗を示し続ける。
 */
export async function withdrawnIntake(vault:Vault,record:z.infer<typeof intakeErrorSchema>,present:ReadonlySet<string>):Promise<boolean>{
 if(record.status!=='error'||isIntakeRefusal(record)||present.has(record.path))return false;
 const m=/^Input\/([^/]+)\.md$/.exec(record.path);
 return m!==null&&await vault.read(pendingPath(m[1]!))===undefined;
}
export async function readIntakeReceipts(config:HubConfig){const vault=new Vault(config),result:IntakeReceipt[]=[];for(const path of await vault.files('90_system/intake'))if(/^90_system\/intake\/REQ-[A-Za-z0-9]{32}\.json$/.test(path)){const receipt=intakeReceiptSchema.parse(JSON.parse((await vault.read(path))!));if(path!==ackPath(receipt.request_id)||receipt.path!==`Input/${receipt.request_id}.md`)throw new Error('受付記録とパスが一致しません');result.push(receipt);}return result;}
export function parseIntakePending(path:string,raw:string,max:number){const snapshot=pendingSchema.parse(JSON.parse(raw));const packet=parseIntake(snapshot.path,snapshot.raw,max);if(path!==pendingPath(packet.request_id)||snapshot.request_id!==packet.request_id||snapshot.request_hash!==hash(snapshot.raw))throw new Error('受付の停止回復記録が一致しません');return{snapshot,packet};}
export interface IngestOptions { limit?:number; dryRun?:boolean; /** この受付ファイル（Input/…）だけを受け付ける。見張り（intake/watch.ts）が、届いて間もない依頼を残すのに使う。 */ paths?:ReadonlySet<string> }
export async function ingest(config:HubConfig,options:IngestOptions={}):Promise<IntakeRunResult>{
 z.object({limit:z.number().int().min(1).optional(),dryRun:z.boolean().optional(),paths:z.instanceof(Set).optional()}).strict().parse(options);
 const vault=new Vault(config),outcome:IntakeRunResult={accepted:0,rejected:0,deferred:0,deduped:0,conflicts:[],requestIds:[],dryRun:options.dryRun===true},maxBytes=config.capture.maxInputChars*4+8192;
 const work=new Map<string,{packet:IntakeRequest;raw:string;path:string;recovery:boolean}>();
 const problem=async(path:string,fileHash:string,status:'error'|'conflict',code:string,retried=false,reason?:IntakeReason)=>{
  if(status==='conflict')outcome.conflicts.push(path);
  const target=`90_system/intake-errors/${hash(path)}.json`,previous=await vault.read(target);
  const same=previous&&(()=>{try{const p=intakeErrorSchema.parse(JSON.parse(previous));return p.file_hash===fileHash&&p.code===code&&p.status===status&&isDeepStrictEqual(p.reason,reason);}catch{return false;}})();
  // 理由付きの拒否と競合は同じ内容なら結果も同じため、書き直さない（同期を起こさない）。
  // 理由のない失敗の再試行だけは、再試行の順番を回すためupdated_atを進める。
  if(same){outcome.deduped++;if(!retried||reason||status==='conflict')return;}else outcome.rejected++;
  if(options.dryRun)return;
  try{await vault.withLock(()=>vault.write(target,JSON.stringify({schema_version:1,path,file_hash:fileHash,status,code,updated_at:new Date().toISOString(),...(reason?{reason}:{})},null,2)+'\n'));}
  catch(error){if(!(error instanceof LockTimeoutError))throw error;/* Writerの混雑で記録できない回は、次の受付で記録し直す。 */}
 };
 // 受領記録が今の内容と一致する依頼は受付済み。受領記録を消すのはまとめる処理だけで、依頼のファイルを先に消すため（依頼のファイルが
 // 残っている間は受領記録も残る）、ロックの外で確かめてよい。
 const acked=async(id:string,path:string,requestHash:string)=>{
  const raw=await vault.read(ackPath(id));if(raw===undefined)return false;
  try{const ack=intakeReceiptSchema.parse(JSON.parse(raw));return ack.request_id===id&&ack.path===path&&ack.request_hash===requestHash;}catch{return false;/* 不正な受領記録は通常の受付で競合として扱う。 */}
 };
 // 受け付けてまとめた依頼（intake/archive.ts）。受領記録のない依頼があるときだけ、1回の受付で1度だけ受付ID・hashを読む。
 let archive:Promise<IntakeArchiveIndex>|undefined;
 const archived=async(id:string)=>{const index=await(archive??=readIntakeArchive(vault,{verify:false}));return index.unreadable.has(id)?'unreadable' as const:index.entries.get(id);};
 // 理由付きの拒否は同じ内容では結果が変わらず、停止回復も要らない。停止回復記録を残すと「回復待ち」がdoctorに残り続けるため片付ける。
 // 拒否の記録（今の内容への理由付きの拒否）が書けていることを同じロック内で確かめてから消し、依頼の痕跡を失わない。
 const dropPending=async(id:string,path:string,requestHash:string)=>{
  if(options.dryRun||await vault.read(pendingPath(id))===undefined)return;
  try{await vault.withLock(async()=>{
   const old=await vault.read(pendingPath(id)),refusal=await vault.read(`90_system/intake-errors/${hash(path)}.json`);if(old===undefined||refusal===undefined)return;
   try{const error=intakeErrorSchema.parse(JSON.parse(refusal));if(pendingSchema.parse(JSON.parse(old)).request_hash!==requestHash||error.path!==path||error.file_hash!==requestHash||!isIntakeRefusal(error))return;}catch{return;/* 不正な記録はdoctorで示す。 */}
   await vault.remove(pendingPath(id));
  });}
  catch(error){if(!(error instanceof LockTimeoutError))throw error;/* Writerの混雑で片付けられない回は、次の受付で片付ける。 */}
 };
 // 今の内容への理由付きの拒否の記録があるか（同じ内容で送り直しても結果は変わらない）。
 const refused=async(path:string,requestHash:string)=>{const raw=await vault.read(`90_system/intake-errors/${hash(path)}.json`);if(raw===undefined)return false;try{const error=intakeErrorSchema.parse(JSON.parse(raw));return error.file_hash===requestHash&&isIntakeRefusal(error);}catch{return false;}};
 // 依頼に添えたファイル（Input/files/<受付ID>）は、受け付けた・理由付きで断った後は要らないため片付ける。
 // 断った後は、拒否の記録（今の内容への理由付きの拒否）が書けていることを同じロック内で確かめてから消す。記録できなかった回にファイルだけを
 // 消すと、次の受付で理由のない失敗になり、本人に保存し直すよう示せないため。
 // 片付けられない回（Writerの混雑・フォルダーの異常）は、次の受付で片付ける（受付の結果は変えない）。
 const dropTransport=async(id:string,refusal?:{path:string;requestHash:string})=>{
  if(options.dryRun)return;
  try{await vault.withLock(async()=>{if(refusal&&!await refused(refusal.path,refusal.requestHash))return;await vault.remove(attachmentTransportPath(id));});}catch{/* 次の受付で片付ける。 */}
 };
 const done=new Set<string>();
 for(const path of await intakePaths(vault)){
  if(options.paths&&!options.paths.has(path))continue;
  if(path.includes('.sync-conflict-')){await problem(path,'sync-conflict','conflict','同期の競合コピーです。通常受付から除外しました');continue;}
  let raw:string|undefined;
  try{
   // 一覧を読んだ後に消えた依頼（端末が受付前に取り下げた・同期で消えた）は、失敗として残さない。
   let info;try{info=await lstat(await vault.path(path));}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')continue;throw error;}
   if(!info.isFile())throw new Error('invalid-file');
   if(!/^Input\/REQ-[A-Za-z0-9]{32}\.md$/.test(path))throw new Error('invalid-path');
   if(Date.now()-info.mtimeMs<2000){outcome.deferred++;continue;}
   const bytes=await vault.readBytes(path,maxBytes);if(!bytes){outcome.deferred++;continue;}raw=decodeIntake(bytes);
   const id=path.slice('Input/'.length,-'.md'.length);if(await acked(id,path,hash(raw))){done.add(id);outcome.deduped++;continue;}
   // 受け付けてまとめた依頼（受領記録はまとめに移した）は受付済み。同期で戻ってきた写しは片付け、同じ受付IDで内容の違う依頼は競合にする。
   // まとめを読めない回（フォルダーの異常）は、受け付けてまとめたかを確かめられないので次の受付に回す。
   let kept;try{kept=await archived(id);}catch{archive=undefined;outcome.deferred++;continue;}
   if(kept==='unreadable'){await problem(path,hash(raw),'conflict','同じ受付IDの依頼のまとめを読めません。doctorで確認してください');continue;}
   if(kept){if(kept.requestHash===hash(raw)&&kept.path===path){done.add(id);outcome.deduped++;if(!options.dryRun)await dropArchivedCopy(config,id,kept.requestHash);}else await problem(path,hash(raw),'conflict','同じ受付IDの依頼は受け付けてまとめ済みです。内容が変更されています');continue;}
   const packet=parseIntake(path,raw,config.capture.maxInputChars),again=await vault.readBytes(path,maxBytes);
   if(!again||hash(decodeIntake(again))!==hash(raw)){outcome.deferred++;continue;}
   // ファイルを添えた依頼は、端末が置いたファイルが届いて大きさがそろうまで保留する（届く前に受け付けて断らない）。
   // 理由付きで断った依頼は、ファイルを片付けた後も断ったままにする（保留に戻さない）。
   if(packet.operation==='capture'&&packet.attachment&&!await refused(path,hash(raw))&&await transportState(await vault.path(attachmentTransportPath(packet.request_id)),packet.attachment.bytes)==='waiting'){outcome.deferred++;continue;}
   work.set(packet.request_id,{packet,raw,path,recovery:false});
  }catch{await problem(path,raw===undefined?'unreadable':hash(raw),'error','受付形式・容量・UTF-8・パスを確認してください');}
 }
 for(const path of await vault.files('90_system/intake/pending')){
  if(!/^90_system\/intake\/pending\/REQ-[A-Za-z0-9]{32}\.json$/.test(path))continue;
  try{const saved=await vault.read(path);if(saved===undefined)continue;/* 一覧を読んだ後に、別の受付が処理し終えて片付けた。 */
   const{snapshot,packet}=parseIntakePending(path,saved,config.capture.maxInputChars);
   if(options.paths&&!options.paths.has(snapshot.path))continue;
   // 受付が終わった後に残った停止回復記録（受領の直後に停止した場合など）は、受領記録と一致すれば片付ける。
   if(await acked(packet.request_id,snapshot.path,snapshot.request_hash)){
    if(!done.has(packet.request_id)){done.add(packet.request_id);outcome.deduped++;}
    if(!options.dryRun)try{await vault.withLock(async()=>{if(await acked(packet.request_id,snapshot.path,snapshot.request_hash))await vault.remove(path);});}catch(error){if(!(error instanceof LockTimeoutError))throw error;}
    continue;
   }
   if(!work.has(packet.request_id)){
   const current=await vault.readBytes(snapshot.path,maxBytes);if(current!==undefined){const raw=decodeIntake(current);if(hash(raw)!==snapshot.request_hash){await problem(snapshot.path,hash(raw),'conflict','同じ受付IDの内容が変更されています');continue;}}
   work.set(packet.request_id,{packet,raw:snapshot.raw,path:snapshot.path,recovery:true});
  }}catch{await problem(path,'invalid-pending','error','受付の停止回復記録が不正です。doctorで確認してください');}
 }
 const ordered:{packet:IntakeRequest;raw:string;path:string;recovery:boolean;failedAt:number|undefined}[]=[];
 for(const item of work.values()){
  const raw=await vault.read(`90_system/intake-errors/${hash(item.path)}.json`);let failedAt:number|undefined;
  let permanent=false;
  if(raw)try{const error=intakeErrorSchema.parse(JSON.parse(raw));if(error.file_hash===hash(item.raw)&&error.status==='error'){failedAt=Date.parse(error.updated_at);permanent=error.reason!==undefined;}}catch{ /* 不正な記録は通常受付で検証・報告する。 */ }
  // 理由付きの拒否（古い訂正対象・既にあるプロジェクトなど）は、同じ内容で再実行しても同じ結果になる。内容が変われば再び受け付ける。
  if(permanent){outcome.deduped++;await dropPending(item.packet.request_id,item.path,hash(item.raw));if(item.packet.operation==='capture'&&item.packet.attachment)await dropTransport(item.packet.request_id,{path:item.path,requestHash:hash(item.raw)});continue;}
  ordered.push({...item,failedAt});
 }
 // 比較用の拒否を確定した後だけ、同じ依頼の一時的な失敗と停止回復の写しを片付ける。
 const finishRefusal=async(id:string,path:string,requestHash:string)=>{
  const target=`90_system/intake-errors/${hash(path)}.json`,raw=await vault.read(target);
  if(raw){
   let parsed:unknown;
   try{parsed=JSON.parse(raw);}catch{/* 壊れた記録は消さずにdoctorで示す。 */}
   const previous=intakeErrorSchema.safeParse(parsed);
   if(previous.success&&previous.data.path===path&&previous.data.file_hash===requestHash&&previous.data.status==='error'&&!previous.data.reason)await vault.remove(target);
  }
  await vault.remove(pendingPath(id));
 };
 // 未試行を先に受け付け、失敗の再試行は古い試行から順に回す。未試行どうしは、本人が操作した日時の順にする
 // （時計の進んだ端末の依頼は日時を受け付けた時刻に抑えて記録するので、まとめて届いても操作の順が残るように）。
 ordered.sort((a,b)=>Number(a.failedAt!==undefined)-Number(b.failedAt!==undefined)||(a.failedAt!==undefined&&b.failedAt!==undefined?a.failedAt-b.failedAt:0)||Number(a.recovery)-Number(b.recovery)||Date.parse(a.packet.occurred_at)-Date.parse(b.packet.occurred_at)||a.path.localeCompare(b.path));
 // 別の受付（見張りとcycle）が同じ依頼を同時に処理しないよう、処理の間は受付ロックを持つ。待っている間に受け付けられた依頼は、受領記録を見て飛ばす。
 const handle=async()=>{
 let attempts=0;
 for(const [index,item] of ordered.entries()){
  const {packet,raw,path}=item,id=packet.request_id,requestHash=hash(raw);
  let attempted=false;
  try{
   const claim=async()=>{
    const existing=await vault.read(ackPath(id));if(existing){const ack=intakeReceiptSchema.parse(JSON.parse(existing));if(ack.request_id!==id||ack.path!==path||ack.operation!==packet.operation||ack.request_hash!==requestHash)throw new Error('conflict');if(!options.dryRun)await vault.remove(pendingPath(id));return'done';}
    // 比較用の拒否も受領と同じく受付IDと元の内容で照合する。拒否の確定直後に止まった場合もここで片付ける。
    if(await workRefused(vault,id,path,requestHash)){
     const pending=await vault.read(pendingPath(id));
     if(pending&&pendingSchema.parse(JSON.parse(pending)).request_hash!==requestHash)throw new Error('conflict');
     if(pending&&!options.dryRun)await finishRefusal(id,path,requestHash);
     return'done';
    }
    // 受付ロックを待っている間に、別の受付が理由付きで断った依頼は、片付けた添付などを探して失敗にし直さない。
    if(await refused(path,requestHash))return'done';
    const old=await vault.read(pendingPath(id));if(old){const{snapshot}=parseIntakePending(pendingPath(id),old,config.capture.maxInputChars);if(snapshot.request_hash!==requestHash)throw new Error('conflict');}
    // 待っている間に端末が取り消した（ファイルを消した）依頼は、読んだ写しで受け付けない。
    else if(!item.recovery&&!await vault.exists(path))return'gone';
    else if(!options.dryRun&&attempts<(options.limit??config.organize.maxItemsPerRun))await vault.create(pendingPath(id),JSON.stringify({schema_version:1,request_id:id,request_hash:requestHash,path,raw})+'\n');return'pending';
   };
   const claimed=await (options.dryRun?claim():vault.withLock(claim));
   if(claimed==='gone')continue;
   if(claimed==='done'){outcome.deduped++;continue;}
   if(attempts>=(options.limit??config.organize.maxItemsPerRun)){outcome.deferred++;continue;}attempts++;attempted=true;outcome.requestIds.push(id);
   if(options.dryRun)continue;
   const definition=findIntakeOperation(packet.operation);if(!definition)throw new Error('受付操作が不正です');
   let result:IntakeReceipt['result'];
   try{await guardLegacyIntake(vault,packet);result=await definition.run({config,vault,id,packet}) as IntakeReceipt['result'];}
   catch(error){
    if(packet.operation!=='work-change'||!(error instanceof WorkError))throw error;
    await vault.withLock(async()=>{
     await refuseWork(vault,id,path,requestHash,error);
     await finishRefusal(id,path,requestHash);
    });
    outcome.rejected++;
    continue;
   }
   const accepted=await vault.withLock(async()=>{
    const receipt={schema_version:1,request_id:id,request_hash:requestHash,path,operation:packet.operation,status:'accepted',received_at:new Date().toISOString(),result};
    // 受領記録を作った後は停止回復記録が要らないため、同じロック内で片付ける（間で停止しても次の受付で片付ける）。
    if(await vault.create(ackPath(id),JSON.stringify(receipt,null,2)+'\n')){await vault.remove(pendingPath(id));return true;}
    const existing=intakeReceiptSchema.parse(JSON.parse((await vault.read(ackPath(id)))!));if(existing.request_hash!==requestHash)throw new Error('conflict');await vault.remove(pendingPath(id));return false;
   });
   if(accepted)outcome.accepted++;else outcome.deduped++;
   if(packet.operation==='capture'&&packet.attachment)await dropTransport(id);
  }catch(error){
   // Writerの混雑でロックを取れなかった回は、依頼の誤りではないため記録せず保留にする（停止回復記録があれば次回に続ける）。
   // 残りも同じロックで止まるので、件数の分だけ待ち続けずに次の回へ回す。
   if(error instanceof LockTimeoutError){outcome.deferred+=ordered.length-index;break;}
   const conflict=error instanceof Error&&(error.message==='conflict'||error.message==='event-conflict');
   const reason=refusalReason(error);
   await problem(path,requestHash,conflict?'conflict':'error',failureCode(error,conflict),attempted,reason);
   // 理由付きの拒否は同じ内容では結果が変わらず、停止回復も要らない。停止回復記録を残すと「回復待ち」がdoctorに残り続けるため片付ける。
   if(reason&&!conflict){await dropPending(id,path,requestHash);if(packet.operation==='capture'&&packet.attachment)await dropTransport(id,{path,requestHash});}
  }
 }
 };
 if(ordered.length){
  let entered=false;
  try{await (options.dryRun?handle():vault.withLock(()=>{entered=true;return handle();},'intake'));}
  catch(error){if(entered||!(error instanceof LockTimeoutError))throw error;/* 依頼の誤りではないため記録せず、次の受付に回す。 */outcome.deferred+=ordered.length;outcome.blocked=true;}
 }
 // 受領記録がある依頼のファイルが残っていれば片付ける（受領の直後に停止した場合など）。
 if(!options.dryRun){
  let names:string[]=[];
  try{names=await readdir(await vault.path(ATTACHMENT_TRANSPORT_DIR));}catch{/* フォルダーがない・読めないときは片付けない。 */}
  for(const name of names)if(requestIdSchema.safeParse(name).success&&await vault.read(ackPath(name))!==undefined)await dropTransport(name);
 }
 return outcome;
}
