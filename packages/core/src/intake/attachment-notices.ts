import { lstat, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Vault, hash } from '../storage.js';
import { ATTACHMENTS_DIR, ATTACHMENT_TRANSPORT_DIR, attachmentTransportPath, transportState } from '../attachments.js';
import type { HubConfig } from '../types.js';
import { parseIntake } from '../intake-format.js';
import { requestIdSchema } from './fields.js';
import { ackPath, intakePaths } from './paths.js';
import { intakeErrorSchema, isIntakeRefusal } from './refusals.js';

const HOUR_MS=60*60*1000,DAY_MS=24*HOUR_MS;
/**
 * 添えたファイルの受け渡しの注意（doctorの注意。Vaultの異常ではない）。
 * - 保存から1時間を過ぎてもファイルが届かない（または途中の）依頼。届くまでメモも受け付けないため、同期を確かめてもらう。
 * - 1日を過ぎても依頼のないファイル（端末が写した後に保存をやめた・失敗したなど）。本体は使わないため、消してかまわない。
 * - 複製の途中で止まった一時ファイル（Input/files・05_filesの`.ctx-`で始まる名前）。
 */
export async function attachmentTransportNotices(config:HubConfig,now=Date.now()):Promise<string[]>{
 const vault=new Vault(config),notices:string[]=[],waiting=new Set<string>();
 const age=async(abs:string)=>{try{const info=await lstat(abs);return now-info.mtimeMs;}catch{return undefined;}};
 for(const path of await intakePaths(vault)){
  if(!/^Input\/REQ-[A-Za-z0-9]{32}\.md$/.test(path))continue;
  let packet;try{const raw=await vault.read(path);if(raw===undefined)continue;packet=parseIntake(path,raw,config.capture.maxInputChars);}catch{continue;/* 不正な依頼は受付の失敗として示す。 */}
  if(packet.operation!=='capture'||!packet.attachment||await vault.read(ackPath(packet.request_id))!==undefined)continue;
  waiting.add(packet.request_id);
  const raw=await vault.read(`90_system/intake-errors/${hash(path)}.json`);
  if(raw!==undefined)try{const error=intakeErrorSchema.parse(JSON.parse(raw));if(error.file_hash===hash((await vault.read(path))!)&&isIntakeRefusal(error))continue;}catch{/* 不正な記録は受付の失敗として示す。 */}
  let state;try{state=await transportState(await vault.path(attachmentTransportPath(packet.request_id)),packet.attachment.bytes,now);}catch{continue;/* 通常のファイルでないものは受付で断る。 */}
  const since=await age(await vault.path(path));
  if(state==='waiting'&&since!==undefined&&since>=HOUR_MS)notices.push(`添えたファイルが届いていない依頼: ${path}（${Math.floor(since/HOUR_MS)}時間前に保存）。保存した端末で同期が終わっているか確かめてください。ファイルが届くまでメモも受け付けません。`);
 }
 let names:import('node:fs').Dirent[]=[];
 try{names=await readdir(await vault.path(ATTACHMENT_TRANSPORT_DIR),{withFileTypes:true});}catch{/* フォルダーがない・読めないときは示さない。 */}
 for(const entry of names){
  if(waiting.has(entry.name))continue;
  const rel=`${ATTACHMENT_TRANSPORT_DIR}/${entry.name}`,since=await age(join(await vault.path(ATTACHMENT_TRANSPORT_DIR),entry.name));
  if(since===undefined||since<DAY_MS)continue;
  // 受け付けた依頼のファイルは、次の受付で片付ける。
  if(requestIdSchema.safeParse(entry.name).success&&await vault.read(ackPath(entry.name))!==undefined)continue;
  notices.push(entry.name.startsWith('.ctx-')?`写す途中で止まった一時ファイル: ${rel}。消してかまいません。`:`依頼のない添付ファイル: ${rel}（${Math.floor(since/DAY_MS)}日前）。本体は使いません。保存をやり直した後や、受け付ける前に取り下げた依頼の残りなら、消してかまいません。`);
 }
 // 05_files/<年-月>/<キー>/ の一時ファイル（複製の途中で止まったもの）。
 const walk=async(abs:string,rel:string,depth:number):Promise<void>=>{
  let entries;try{entries=await readdir(abs,{withFileTypes:true});}catch{return;}
  for(const entry of entries){
   const childAbs=join(abs,entry.name),childRel=`${rel}/${entry.name}`;
   if(entry.isDirectory()&&depth<2)await walk(childAbs,childRel,depth+1);
   else if(entry.isFile()&&entry.name.startsWith('.ctx-tmp-')){const since=await age(childAbs);if(since!==undefined&&since>=DAY_MS)notices.push(`複製の途中で止まった一時ファイル: ${childRel}。消してかまいません。`);}
  }
 };
 try{await walk(await vault.path(ATTACHMENTS_DIR),ATTACHMENTS_DIR,0);}catch{/* フォルダーがないときは示さない。 */}
 return notices;
}
