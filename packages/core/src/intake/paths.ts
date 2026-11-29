import { readdir } from 'node:fs/promises';
import type { Vault } from '../storage.js';
import { ATTACHMENT_TRANSPORT_DIR } from '../attachments.js';

/** 受領記録と停止回復記録の置き場。 */
export const ackPath=(id:string)=>`90_system/intake/${id}.json`,pendingPath=(id:string)=>`90_system/intake/pending/${id}.json`;
export async function intakePaths(vault:Vault):Promise<string[]>{
 let entries;try{entries=await readdir(await vault.path('Input'),{withFileTypes:true});}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return[];throw error;}
 // Input/filesは、依頼に添えるファイルを端末が置くフォルダー（依頼の受付で読む）。
 return entries.filter(e=>!e.name.startsWith('.')&&!e.name.endsWith('.tmp')&&!(e.isDirectory()&&`Input/${e.name}`===ATTACHMENT_TRANSPORT_DIR)).map(e=>`Input/${e.name}`).sort();
}
