import { hiddenBySplit, readMemoSplitState } from './memo-splits.js';
import {readProjectCatalog,type AdoptionTarget,type ReviewProject} from './knowledge-scope.js';
import {readAnswerUndos,restoredCandidates} from './answer-undos.js';
import type { HubConfig } from './types.js';
import {unlink} from 'node:fs/promises';
import {Vault,hash,parseMarkdown} from './storage.js';
import {readCorrectionChains} from './corrections.js';
import {readProjectCandidate,readProjectCoverage,readProjectDecision,UNREADABLE_DECISION_WARNING,type ProjectCoverageIndex} from './project-proposals.js';
import {groupProposals,similarToProject} from './project-proposal-groups.js';
import {readProjects} from './projects.js';
import {readKnowledgeCandidate,reviewRead,unavailableCandidate} from './knowledge-candidates.js';
import {projectProposalSchema} from './llm.js';
import {policyReviewDays,policyReviewItems} from './policy-reviews.js';
import {computeScopeFolds,policyFoldsFor,readFoldRecords,ulidTime} from './item-folds.js';
export interface ReviewCandidate {
  id:string; kind:'project'|'knowledge'|'decision'|'preference'|'unknown';
  path:string; title:string; claim:string; rationale:string; inputIds:string[];
  candidateHash:string; status:'pending'|'approved'|'rejected'|'stale'|'unavailable';
  warnings:string[]; reflected:boolean; generatedAt?:string; supersedes?:string;
  projectSuggestions:{projectId:string;title:string;source:'explicit'|'inferred';confidence?:number}[]; suggestedTarget?:AdoptionTarget; retired:boolean; retiredAt?:string;
  adoptedTarget?:AdoptionTarget; decisionId?:string; targetPath?:string; confirmationToken?:string; aliases?:string[]; keywords?:string[];
  /** プロジェクト案だけ。同じ対象を指す確認待ちの案をまとめたとき、まとめられた側の案に付く代表の案のID。 */
  duplicateOf?:string;
  /** プロジェクト案だけ。代表の案に付く、まとめた案のID（古い順）。判断済みの案では、同じ判断としてまとめた案のID。 */
  duplicates?:string[];
  /** プロジェクト案だけ。代表の案とまとめて判断された案に付く、代表の案のID。decisionIdは代表の案の判断記録を指す。 */
  coveredBy?:string;
  /**
   * 確認待ちのプロジェクト案だけ。この案と同じ対象を指すと見なせる、既にあるプロジェクトのID（ID順にSIMILAR_PROJECTS_MAX件まで）。
   * 名前か別名が一致する案は古い案になるので、ここに付くのは名前が含まれる・キーワードの大半が同じで名前も似ている案。採用はできる（別のプロジェクトになる）。
   */
  similarProjects?:string[];
  /** 確認待ちの方針の候補だけ。ほぼ同じ内容として代表の候補へまとめた候補に付く、代表の候補のID（item-folds.ts）。 */
  foldedInto?:string;
  /** 確認待ちの方針の候補だけ。代表の候補に付く、まとめた候補のID（古い順）とまとめた理由（same-text: 同じ文面 / ai: AIが同じことと判定）。 */
  folded?:{id:string;source:'same-text'|'ai'}[];
  /** 本人が却下を取り消した候補だけ。取り消した日時と、同じ中身で出し直した候補のID（もう選べない案は出し直さないので付かない）。 */
  undoneAt?:string; undoneAs?:string;
  /** 却下の取り消しで出し直した候補だけ。元の候補のID。 */
  undoOf?:string;
  dependencies:Record<string,string|null>;
  /** 有効な方針（判断・好み）だけ。採用か前回「まだ有効」と確かめた日時（since）から、見直しの日数（reviewDays）が過ぎたか。0日の設定では付かない。 */
  policyReview?:{due:boolean;since:string;days:number;reviewDays:number;confirmedAt?:string};
}
/** 確認待ちのプロジェクト案に添える、似ているプロジェクトの上限。 */
export const SIMILAR_PROJECTS_MAX=3;
export interface ReviewIndex {schema_version:1;generated_at:string;projects:ReviewProject[];items:ReviewCandidate[]}
async function projectReview(config:HubConfig,id:string,coverage:ProjectCoverageIndex):Promise<ReviewCandidate>{
 const vault=new Vault(config),path=`90_system/project-candidates/${id}.md`,item=unavailableCandidate(id,path);
 const depend=async(p:string)=>{const raw=await reviewRead(vault,p);item.dependencies[p]=raw===undefined?null:hash(raw);return raw;};
 try{
  const current=await depend(path),decisionPath=`90_system/project-approvals/PAPR-${id.slice(5)}.json`;
  await depend(decisionPath);const decision=await readProjectDecision(vault,id);
  const raw=decision?.candidate_snapshot??current;if(!raw)throw new Error('候補がありません');
  const meta=parseMarkdown(raw).meta;
  const candidate=decision?undefined:await readProjectCandidate(config,id,coverage),covered=decision?undefined:coverage.covered.get(id);
  const proposal=decision?projectProposalSchema.parse(meta.proposal):candidate!.proposal;
  Object.assign(item,{kind:'project',aliases:proposal.aliases,keywords:proposal.keywords,title:proposal.title,claim:proposal.title,rationale:proposal.rationale,inputIds:meta.evidence_ids,candidateHash:hash(raw),status:decision?(decision.action==='approve'?'approved':'rejected'):candidate!.status,warnings:[],generatedAt:meta.generated_at,confirmationToken:covered?undefined:candidate?.confirmationToken});
  await depend(`90_system/project-confirmations/${id}.json`);
  const chain=(await readCorrectionChains(config)).find(c=>c.root.id===meta.root_input_id);
  if(chain){for(const i of [chain.root,...chain.revisions])await depend(i.path);if(chain.evidenceHash!==meta.evidence_hash)item.warnings.push('根拠に新しい訂正があります。');}
  // 根拠のメモか確認情報が未同期の案は、採用も却下もできない「確かめられない候補」として示す。
  if(item.status==='stale'&&candidate?.unsynced){item.status='unavailable';item.warnings.push('根拠のメモか確認情報が未同期です。同期後に確認してください。');}
  if(item.status==='stale')item.warnings.push(coverage.unreadable.length?UNREADABLE_DECISION_WARNING:'候補が古いか、確認情報の同期が不足しています。');
  // 承認の判断記録が、プロジェクト定義へ反映済みかを確かめる。
  const reflect=async(record:NonNullable<typeof decision>,projectId:unknown)=>{
   if(record.action!=='approve'){item.reflected=true;return;}
   item.targetPath=`10_projects/${projectId}/project.md`;
   const target=await depend(item.targetPath),markerRaw=await depend(`90_system/project-approvals/materialized/${record.id}.json`);
   if(target&&markerRaw){const marker=JSON.parse(markerRaw);item.reflected=parseMarkdown(target).meta.id===projectId&&marker.decision_id===record.id&&marker.decision_hash===hash(JSON.stringify(record))&&marker.project_id===projectId;}
   if(!item.reflected)item.warnings.push('承認記録はありますが、プロジェクトへの反映を確認できません。');
  };
  if(decision){
   item.decisionId=decision.id;
   if(decision.covers)item.duplicates=decision.covers.map(c=>c.candidate_id);
   if(current===undefined||hash(current)!==decision.candidate_hash)item.warnings.push('元候補が変更・欠損しています。承認時点の内容を表示しています。');
   await reflect(decision,meta.project_id);
  }else if(covered){
   // 代表の案とまとめて判断された案。判断と反映の状態は、代表の案の判断記録に従う。
   await depend(`90_system/project-approvals/PAPR-${covered.by.slice(5)}.json`);
   const by=await readProjectDecision(vault,covered.by);if(!by)throw new Error('代表の案の判断記録がありません');
   item.coveredBy=covered.by;item.decisionId=by.id;
   if(hash(raw)!==covered.candidateHash)item.warnings.push('まとめて判断した後に元候補が変更されています。');
   await reflect(by,parseMarkdown(by.candidate_snapshot).meta.project_id);
  }
  return item;
 }catch{item.status='unavailable';item.warnings.push('候補・根拠・承認記録を確認できません。');return item;}
}
/** 話ごとに分けたことのあるメモ（訂正を含む）→元のメモ。hiddenは、そのうち今は数えない入力。 */
async function splitFamilies(config:HubConfig,vault:Vault):Promise<{family:Map<string,string>;hidden:Set<string>}>{
 const state=await readMemoSplitState(vault),family=new Map<string,string>(),hidden=new Set<string>();if(!state.splits.size&&!state.withdrawn.size)return{family,hidden};
 const origins=new Set([...state.splits.keys(),...state.withdrawn.values()]);
 for(const c of await readCorrectionChains(config)){
  const origin=origins.has(c.root.id)?c.root.id:c.root.split_from?.input_id;if(origin===undefined)continue;
  for(const i of [c.root,...c.revisions]){family.set(i.id,origin);if(hiddenBySplit(state,c.root))hidden.add(i.id);}
 }
 return{family,hidden};
}
export async function readReviewCandidates(config:HubConfig,options:{now?:Date}={}):Promise<ReviewCandidate[]>{
 const vault=new Vault(config),ids=new Map<string,'knowledge'|'project'>(),coverage=await readProjectCoverage(vault);
 for(const path of await vault.files('90_system/candidates')){const m=/^90_system\/candidates\/(CAN-[0-9A-HJKMNP-TV-Z]{26})\.md$/.exec(path);if(m)ids.set(m[1]!,'knowledge');}
 for(const path of await vault.files('90_system/approvals')){const m=/^90_system\/approvals\/APR-([0-9A-HJKMNP-TV-Z]{26})\.json$/.exec(path);if(m)ids.set(`CAN-${m[1]}`,'knowledge');}
 for(const path of await vault.files('90_system/project-candidates')){const m=/^90_system\/project-candidates\/(PCAN-[0-9A-HJKMNP-TV-Z]{26})\.md$/.exec(path);if(m)ids.set(m[1]!,'project');}
 for(const path of await vault.files('90_system/project-approvals')){const m=/^90_system\/project-approvals\/PAPR-([0-9A-HJKMNP-TV-Z]{26})\.json$/.exec(path);if(m)ids.set(`PCAN-${m[1]}`,'project');}
 const items:ReviewCandidate[]=[],{family,hidden}=await splitFamilies(config,vault);
 // 本人が資料にしたメモの未採用分だけを外す。判断済みの候補と手で提案したものは残す。
 const { referenceMemoIds, readReferenceMarks } = await import('./reference-marks.js');
 const references = referenceMemoIds((await readReferenceMarks(vault)).records);
 const suppressed = new Set(references.size ? (await readCorrectionChains(config)).filter(c => c.root.kind === 'memo' && references.has(c.root.id)).map(c => c.root.id) : []);
 for(const[id,kind]of ids)items.push(kind==='project'?await projectReview(config,id,coverage):await readKnowledgeCandidate(config,id));
 if(suppressed.size)items.splice(0,items.length,...items.filter(i=>i.decisionId||!i.inputIds.some(id=>suppressed.has(id))));
 // 読取途中の別版を混ぜた一覧を操作可能としない。indexの依存は取得値と再照合する。
 for(const item of items){
  try{
   for(const[path,want]of Object.entries(item.dependencies)){
    const raw=await reviewRead(vault,path),actual=raw===undefined?null:hash(raw);
    if(actual!==want)throw new Error('変更');
   }
  }catch{item.status='unavailable';item.reflected=false;item.warnings.push('一覧の取得中に根拠が変更されました。再読込してください。');}
 }
 // 本人が取り消した却下に、取り消した日時と出し直した候補を添える。
 const undos=(await readAnswerUndos(vault)).records,undoneBy=new Map([...undos.values()].flatMap(u=>(u.candidates??[]).map(c=>[c.to,c.from] as const)));
 for(const item of items){
  const undo=item.status==='rejected'&&item.decisionId?undos.get(item.decisionId):undefined,to=undo?.candidates?.find(c=>c.from===item.id)?.to,from=undoneBy.get(item.id);
  if(undo)Object.assign(item,{undoneAt:undo.created_at,...(to?{undoneAs:to}:{})});
  if(from)item.undoOf=from;
 }
 // 話ごとに分けている元のメモ・分けるのをやめたメモから出た確認待ちの候補は出さない（分けたメモ・元のメモの方から出る。判断済みのものは残す）。
 // 同じ話から出た同じ内容の候補を本人がもう判断していれば、分けた後の整理で出直したものも確認待ちにしない。
 if(family.size){
  const inputOf=(i:ReviewCandidate)=>(i.undoOf&&i.inputIds.at(-1))||i.id.replace(/^P?CAN-/,'IN-'),same=(i:ReviewCandidate)=>`${family.get(inputOf(i))}\n${i.kind==='project'?'project':'claim'}\n${i.claim.normalize('NFKC').replace(/\s+/g,' ').trim()}`;
  const judged=new Set(items.filter(i=>(i.status==='approved'||i.status==='rejected')&&!i.undoneAt&&family.has(inputOf(i))).map(same));
  items.splice(0,items.length,...items.filter(i=>i.status!=='pending'||!(hidden.has(inputOf(i))||(family.has(inputOf(i))&&judged.has(same(i))))));
 }
 // 同じ対象を指す確認待ちのプロジェクト案をまとめる。まとめられた案も一覧に残し（まとめを知らない版の端末は個別に表示する）、代表の案を示す。
 const byId=new Map(items.map(i=>[i.id,i]));
 for(const group of groupProposals(items.filter(i=>i.kind==='project'&&i.status==='pending').map(i=>({id:i.id,proposal:{title:i.title,aliases:i.aliases??[],keywords:i.keywords??[]},generatedAt:i.generatedAt??''})))){
  if(!group.duplicates.length)continue;
  byId.get(group.representative.id)!.duplicates=group.duplicates.map(d=>d.id);
  for(const d of group.duplicates)byId.get(d.id)!.duplicateOf=group.representative.id;
 }
 // 既にあるプロジェクトと似ている確認待ちの案に、そのプロジェクトを添える（similarToProject。案どうしをまとめる判定よりゆるい）。
 // 採用すると別のプロジェクトになるので、本人が同じものかを確かめられるようにする。
 // 統合済みのプロジェクトは示さない（名前とキーワードは統合先が別名・キーワードとして引き継ぐ）。定義を読めないときは添えない（doctorで示す）。
 try{
  const projects=(await readProjects(config)).filter(p=>!p.merged_into);
  for(const item of items){
   if(item.kind!=='project'||item.status!=='pending')continue;
   const similar=projects.filter(p=>similarToProject({title:item.title,aliases:item.aliases??[],keywords:item.keywords??[]},p)).map(p=>p.id).sort().slice(0,SIMILAR_PROJECTS_MAX);
   if(similar.length)item.similarProjects=similar;
  }
 }catch{/* 上のとおり。 */}
 // ほぼ同じ内容の確認待ちの方針の候補を、代表の候補へまとめる（item-folds.ts）。まとめた候補も一覧に残し（まとめを知らない版の端末は個別に表示する）、代表の候補を示す。
 try{
  const pending=items.filter(i=>i.id.startsWith('CAN-')&&i.status==='pending'),restored=await restoredCandidates(vault),records=policyFoldsFor(await readFoldRecords(vault),restored);
  const folded=computeScopeFolds(pending.map(i=>({key:i.id,section:'policy' as const,text:i.claim,at:ulidTime(restored.origin(i.id))})),records);
  for(const e of folded.entries){byId.get(e.key)!.foldedInto=e.into.key;(byId.get(e.into.key)!.folded??=[]).push({id:e.key,source:e.source});}
 }catch{/* まとめの記録を読めないときは、まとめずに示す。 */}
 // 有効な方針に見直しの状態を添える。読めなくても一覧は作る（HOMEの「失敗と競合」に示す）。
 try{const reviewDays=policyReviewDays(config),{items:reviews}=await policyReviewItems(config,vault,{now:options.now});for(const r of reviews){const item=byId.get(`CAN-${r.knowledgeId.slice(4)}`);if(item&&item.status==='approved'&&!item.retired)item.policyReview={due:r.due,since:r.since,days:r.days,reviewDays,...(r.confirmedAt?{confirmedAt:r.confirmedAt}:{})};}}catch{/* 方針の集約を読めないときは見直しの状態を付けない。 */}
 return items.sort((a,b)=>(b.generatedAt??'').localeCompare(a.generatedAt??'')||a.id.localeCompare(b.id));
}
export async function buildReviewIndex(config:HubConfig,options:{now?:Date}={}):Promise<ReviewIndex>{return{schema_version:1,generated_at:new Date().toISOString(),projects:await readProjectCatalog(new Vault(config)),items:await readReviewCandidates(config,options)};}

// 端末の1MiB/file上限より小さく分割する。pageは派生物で、rootを最後に置き換える。
export function encodeReviewIndex(index:ReviewIndex):Map<string,string>{
 const files=new Map<string,string>(),encode=(value:unknown)=>JSON.stringify(value)+'\n',max=512*1024;
 const rootPath='90_system/review/index.json',flat=encode(index);
 if(Buffer.byteLength(flat)<=max){files.set(rootPath,flat);return files;}
 const pages:{path:string;hash:string}[]=[];let chunk:ReviewCandidate[]=[];
 const flush=()=>{if(!chunk.length)return;const path=`90_system/review/page-${String(pages.length).padStart(5,'0')}.json`,raw=encode({schema_version:1,items:chunk});files.set(path,raw);pages.push({path,hash:hash(raw)});chunk=[];};
 for(const original of index.items){
  let item=original;
  if(Buffer.byteLength(encode({schema_version:1,items:[item]}))>max)item={...unavailableCandidate(item.id,item.path),warnings:['候補の参照数が端末の上限を超えています。Mac側で確認してください。']};
  if(Buffer.byteLength(encode({schema_version:1,items:[...chunk,item]}))>max)flush();
  chunk.push(item);
 }
 flush();const root=encode({...index,items:[],pages});if(Buffer.byteLength(root)>max)throw new Error('候補一覧の容量が上限を超えています');files.set(rootPath,root);return files;
}
export async function writeReviewIndexLocked(vault:Vault,index:ReviewIndex):Promise<void>{
 const files=encodeReviewIndex(index);for(const[path,raw]of files)await vault.write(path,raw);
 for(const path of await vault.files('90_system/review'))if(/^90_system\/review\/page-\d{5}\.json$/.test(path)&&!files.has(path))await unlink(await vault.path(path));
}
