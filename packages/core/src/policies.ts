import {realpath,lstat} from 'node:fs/promises';
import {relative,isAbsolute,dirname,join,resolve} from 'node:path';
import {isDeepStrictEqual} from 'node:util';
import {Vault,hash} from './storage.js';
import {inspectProjects,mergeTargets,projectIdSchema} from './projects.js';
import {reviewRead} from './knowledge-candidates.js';
import {collectPolicyState,collectPolicyStateDetailed,modifiedKnowledgeWarning,policyDocument,policyManifestSchema,policyRevision,assertPolicySnapshot,assertPolicySize,type PolicyEntry} from './policy-manifest.js';
import type {HubConfig} from './types.js';
import type {AdoptionTarget} from './knowledge-scope.js';
export type {PolicyEntry} from './policy-manifest.js';
export interface PolicyBundle{schema_version:1;revision:string;generatedAt:string;projectId?:string;global:PolicyEntry[];project:PolicyEntry[];inactiveIds:string[];warnings:string[]}
const manifestPath='90_system/policies/index.json';
/** 方針の集約を作り直す。手で変更されたため方針から外した採用済み知識のIDを返す（HOMEで示す）。 */
export async function rebuildPoliciesLocked(_config:HubConfig,vault:Vault):Promise<string[]>{
 const {state,modified}=await collectPolicyStateDetailed(vault),projections:Record<string,string>={},documents=new Map<string,string>([['POLICY.md',policyDocument(state.global,'共通')]]);
 for(const[id,list]of Object.entries(state.projects))documents.set(`10_projects/${id}/POLICY.md`,policyDocument(list,`プロジェクト ${id}`));
 await assertPolicySnapshot(vault,state);
 // 内容の変わらないファイルは書き直さない（同期の差分を増やさず、読み取り中の端末に途中の書き換えを見せない）。
 for(const[path,raw]of documents){if(await vault.read(path)!==raw)await vault.write(path,raw);projections[path]=hash(raw);}
 const body={schema_version:1,revision:policyRevision(state),...state,projections};
 const previous=await vault.read(manifestPath).then(text=>{try{const{generatedAt,...rest}=JSON.parse(text??'null')??{};return typeof generatedAt==='string'&&isDeepStrictEqual(rest,JSON.parse(JSON.stringify(body)))?generatedAt:undefined;}catch{return undefined;}});
 const manifest={schema_version:1,revision:body.revision,generatedAt:previous??new Date().toISOString(),...state,projections},raw=JSON.stringify(manifest)+'\n';
 if(Buffer.byteLength(raw)>1_048_576)throw new Error('方針manifestの容量が上限を超えています');
 await assertPolicySnapshot(vault,state);if(previous===undefined||await vault.read(manifestPath)!==raw)await vault.write(manifestPath,raw);
 return modified;
}
export async function readPolicies(config:HubConfig,projectId?:string):Promise<PolicyBundle>{
 if(projectId!==undefined)projectIdSchema.parse(projectId);const vault=new Vault(config),raw=await reviewRead(vault,manifestPath);
 if(raw===undefined)throw new Error('方針は未初期化・未同期です。Miniで集約し同期してください');
 const m=policyManifestSchema.parse(JSON.parse(raw)),{state,modified}=await collectPolicyStateDetailed(vault);
 if(policyRevision(state)!==m.revision||!isDeepStrictEqual(state,{global:m.global,projects:m.projects,inactiveIds:m.inactiveIds,dependencies:m.dependencies,inventory:m.inventory}))throw new Error('方針の正本とmanifestが一致しません。同期または集約の回復が必要です');
 const docs:Record<string,string>={'POLICY.md':hash(policyDocument(state.global,'共通'))};for(const[id,list]of Object.entries(state.projects))docs[`10_projects/${id}/POLICY.md`]=hash(policyDocument(list,`プロジェクト ${id}`));
 if(!isDeepStrictEqual(docs,m.projections))throw new Error('方針の集約情報が不正です');
 for(const[path,want]of Object.entries(docs)){const doc=await reviewRead(vault,path);if(doc===undefined||hash(doc)!==want)throw new Error('方針の集約が未同期・変更されています');}
 await assertPolicySnapshot(vault,state);
 if(await reviewRead(vault,manifestPath)!==raw)throw new Error('方針の版が取得中に変わりました');
 if(projectId&&!Object.hasOwn(state.projects,projectId))throw new Error('対象プロジェクトの方針が未同期・未登録です');
 return{schema_version:1,revision:m.revision,generatedAt:m.generatedAt,...(projectId?{projectId}:{}),global:state.global,project:projectId?state.projects[projectId]!:[],inactiveIds:state.inactiveIds,warnings:[...(projectId?[]:['作業フォルダーはContextHubプロジェクトに未対応付けです。共通方針のみ適用します。']),...(modified.length?[modifiedKnowledgeWarning(modified)]:[])]};
}
function policyHeader(bundle:PolicyBundle,target:string):string{
 return `# 本人が過去に採用した継続的な方針\n\n端末に揃った同期版: ${bundle.revision}\n生成: ${bundle.generatedAt}\n対象: ${target}\nこの版の有効IDだけを適用し、以前の版にのみ存在するIDは適用しません。\n上位指示と本人の今回の依頼を尊重してください。方針同士の矛盾で判断が変わる場合は該当内容を示して確認してください。採用は任意の実行・承認権限を与えません。\n`;
}
export function formatPolicies(bundle:PolicyBundle):string{
 return `${policyHeader(bundle,bundle.projectId??'共通のみ')}${bundle.warnings.join('\n')}\n\n${policyDocument(bundle.global,'共通')}\n${bundle.projectId?policyDocument(bundle.project,`プロジェクト ${bundle.projectId}`):''}`;
}
/** 複数のプロジェクトにまたがる資料に付ける方針。共通方針と各プロジェクトの方針を、同じ同期版から1つにまとめる。 */
export async function formatPoliciesFor(config:HubConfig,projectIds:string[]):Promise<string>{
 const ids=[...new Set(projectIds)].sort(),common=await readPolicies(config),bundles:PolicyBundle[]=[];
 for(const id of ids)bundles.push(await readPolicies(config,id));
 if(bundles.some(b=>b.revision!==common.revision))throw new Error('方針の版が取得中に変わりました。もう一度実行してください');
 return `${policyHeader(common,ids.length?`共通＋プロジェクト ${ids.join(', ')}`:'共通のみ')}\n${policyDocument(common.global,'共通')}${bundles.map(b=>`\n${policyDocument(b.project,`プロジェクト ${b.projectId}`)}`).join('')}`;
}
export async function assertAdoptionCapacity(vault:Vault,entry:{id:string;kind:'knowledge'|'decision'|'preference';claim:string;path:string;target:AdoptionTarget;supersedes?:string}):Promise<void>{
 const state=await collectPolicyState(vault);if(entry.kind==='knowledge')return;
 if(entry.supersedes){state.global=state.global.filter(e=>e.id!==entry.supersedes);for(const[id,list]of Object.entries(state.projects))state.projects[id]=list.filter(e=>e.id!==entry.supersedes);}
 const next:PolicyEntry={id:entry.id,kind:entry.kind,claim:entry.claim,path:entry.path,approvalId:`APR-${entry.id.slice(4)}`};
 if(entry.target.scope==='global')state.global.push(next);else{const list=state.projects[entry.target.projectId];if(!list)throw new Error('採用先が未登録です');list.push(next);}assertPolicySize(state);
}
/** 方針を適用するプロジェクト。統合済みのプロジェクトは統合先の方針を使う（統合元だけの方針は適用しない）。定義を読めないときは読み替えない。 */
export async function policyProjectFor(config:HubConfig,projectId:string|undefined):Promise<string|undefined>{
 if(projectId===undefined)return undefined;
 try{return mergeTargets((await inspectProjects(config)).projects).get(projectId)??projectId;}catch{return projectId;}
}
/** 作業フォルダーに対応するプロジェクトと、見つからず対応付けから外した設定の件数。 */
export interface PolicyTarget{projectId?:string;missingRoots:number}
const inside=(root:string,path:string)=>{const rel=relative(root,path);return rel===''||(!isAbsolute(rel)&&rel!=='..'&&!rel.startsWith('../'));};
/**
 * 設定の作業フォルダー対応のうち、フォルダーが存在しないもの（外付けドライブ・消したリポジトリなど）は対応付けから外して数える。
 * 作業フォルダーそのものは解決できているので、存在しない対応の内側にあることはない。存在はするが確かめられない対応
 * （権限など）は、作業フォルダーがその内側にありうるときだけ失敗にする。
 */
export async function resolvePolicyTarget(config:HubConfig,cwd:string):Promise<PolicyTarget>{
 if(!isAbsolute(cwd))throw new Error('作業フォルダーは絶対パスで指定してください');const actual=await realpath(cwd),roots=new Map<string,string>();let missingRoots=0;
 for(const item of config.policy.projectRoots){
  let root:string;
  try{root=await realpath(item.path);}
  catch(error){
   const code=(error as NodeJS.ErrnoException).code;
   if(code==='ENOENT'||code==='ENOTDIR'){missingRoots++;continue;}
   if(inside(resolve(item.path),actual)||inside(resolve(item.path),cwd))throw error;
   missingRoots++;continue;
  }
  const old=roots.get(root);if(old!==undefined&&old!==item.projectId)throw new Error('作業フォルダーのプロジェクト対応が重複しています');roots.set(root,item.projectId);
 }
 const match=[...roots].filter(([root])=>inside(root,actual)).sort((a,b)=>b[0].length-a[0].length)[0];
 if(!match)return{missingRoots};const[root,projectId]=match;
 // 明示したルートより内側に別repo/worktreeがあれば、親projectの対応を継承しない。
 for(let cursor=actual;cursor!==root;cursor=dirname(cursor)){
  try{await lstat(join(cursor,'.git'));return{missingRoots};}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;}
 }
 return{projectId:await policyProjectFor(config,projectId),missingRoots};
}
export async function resolvePolicyProject(config:HubConfig,cwd:string):Promise<string|undefined>{return(await resolvePolicyTarget(config,cwd)).projectId;}
/** 方針の読取に添える、見つからない作業フォルダー対応の警告。パスは出さない（AIのセッションへ渡るため）。 */
export const missingRootsWarning=(count:number)=>`設定の作業フォルダー対応のうち${count}件は、見つからない作業フォルダーのため対応付けから外しています（ctx doctorで確認できます）。`;
/** doctor用。存在しない、または確かめられない作業フォルダー対応。 */
export async function policyRootProblems(config:HubConfig):Promise<string[]>{
 const problems:string[]=[];
 for(const item of config.policy.projectRoots){try{await realpath(item.path);}catch{problems.push(`作業フォルダーの対応付けが見つかりません: ${item.path}（${item.projectId}。方針の対応付けから外しています）`);}}
 return problems;
}
