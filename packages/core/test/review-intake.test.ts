import {afterEach,expect,test,vi} from 'vitest';
import {rm} from 'node:fs/promises';
import {workflowSetup,packet} from './workflow-fixtures.js';
import {aiCandidate,scopedAiCandidate} from './review-fixtures.js';
import {approve,propose,reject} from '../src/approvals.js';
import {ingest,intakeErrorMessage,intakeErrorSchema,isIntakeRefusal,readIntakeReceipts,intakeReceiptSchema} from '../src/intake.js';
import {parseIntake} from '../src/intake-format.js';
import {Vault,hash,markdown} from '../src/storage.js';
import {readInputs} from '../src/capture.js';
import {correctInput} from '../src/corrections.js';
import {MockLlm} from '../src/llm.js';
import {organize} from '../src/organize.js';
import {readReviewCandidates} from '../src/candidate-review.js';
import {doctor} from '../src/doctor.js';
const roots:string[]=[];afterEach(async()=>{vi.restoreAllMocks();await Promise.all(roots.splice(0).map(p=>rm(p,{recursive:true,force:true})));});
test.each(['knowledge','decision','preference'] as const)('Inputから%sを採用し別REQの同判断を集約する',async kind=>{
 const{config,vault}=await workflowSetup(roots),c=await propose(config,{kind,claim:'Markdownを使う'});
 const fields={operation:'knowledge-approve',scope:'global',candidate_id:c.candidateId,candidate_hash:c.hash,confirmed:true};
 const p=await packet(config,fields,''),before=await vault.read(p.path);
 expect((await ingest(config)).accepted).toBe(1);
 await packet(config,fields,'');expect((await ingest(config)).accepted).toBe(1);
 expect(await vault.files('30_knowledge')).toHaveLength(1);expect(await vault.files('90_system/approvals')).toHaveLength(1);
 const acks=await readIntakeReceipts(config);expect(acks).toHaveLength(2);expect(acks.every(a=>'approvalId'in a.result)).toBe(true);
 await packet(config,{operation:'knowledge-reject',candidate_id:c.candidateId,candidate_hash:c.hash,confirmed:true},'');expect((await ingest(config)).rejected).toBe(1);
 expect(await vault.read(p.path)).toBe(before);expect(await readInputs(config)).toHaveLength(0);expect((await doctor(config)).issues.join(' ')).not.toContain('受付記録が不正');
});
test('確認・hash・本文・結果型の組合せを厳密に検証する',()=>{
 const id='REQ-'+'a'.repeat(32),meta={schema_version:1,request_id:id,operation:'knowledge-approve',scope:'global',candidate_id:'CAN-'+'0'.repeat(26),candidate_hash:'a'.repeat(64),confirmed:true,source:'quickadd',occurred_at:'2026-11-01T00:00:00Z'},path=`Input/${id}.md`;
 expect(parseIntake(path,markdown(meta,''),8000).operation).toBe('knowledge-approve');
 for(const extra of [{confirmed:false},{candidate_hash:'x'},{candidate_id:'PCAN-'+'0'.repeat(26)}])expect(()=>parseIntake(path,markdown({...meta,...extra},''),8000)).toThrow();
 expect(()=>parseIntake(path,markdown(meta,'採用する'),8000)).toThrow();
 expect(intakeReceiptSchema.safeParse({schema_version:1,request_id:id,request_hash:'a'.repeat(64),path,operation:'capture',status:'accepted',received_at:meta.occurred_at,result:{candidateId:meta.candidate_id,approvalId:'APR-'+'0'.repeat(26),deduped:false}}).success).toBe(false);
});
test('候補hashが同じでも根拠の訂正後は受け付けない',async()=>{
 const f=await aiCandidate(roots);await correctInput(f.config,f.input.inputId,{source:'cli',occurredAt:'2026-11-01T02:00:00Z',text:'正本方針を再検討'});
 await packet(f.config,{operation:'knowledge-approve',scope:'global',candidate_id:f.id,candidate_hash:f.hash,confirmed:true},'');
 expect((await ingest(f.config)).rejected).toBe(1);expect(await f.vault.files('90_system/approvals')).toHaveLength(0);
});
test('承認記録の直後に停止しても受付snapshotから同じ知識へ回復する',async()=>{
 const{config,vault}=await workflowSetup(roots),c=await propose(config,{claim:'保存方針'}),p=await packet(config,{operation:'knowledge-approve',scope:'global',candidate_id:c.candidateId,candidate_hash:c.hash,confirmed:true},'');
 const create=Vault.prototype.create;vi.spyOn(Vault.prototype,'create').mockImplementation(async function(this:Vault,path,text){if(path.startsWith('30_knowledge/'))throw new Error('停止');return create.call(this,path,text);});
 expect((await ingest(config)).rejected).toBe(1);expect(await vault.files('90_system/approvals')).toHaveLength(1);vi.restoreAllMocks();
 await rm(await vault.path(p.path));expect((await ingest(config)).accepted).toBe(1);expect(await vault.files('30_knowledge')).toHaveLength(1);
});
test('同じ内容では受け付けられない判断は、理由を付けて断って試し直さない',async()=>{
 const f=await scopedAiCandidate(roots,'hub'),project='10_projects/hub/project.md',other=await propose(f.config,{claim:'外した方針'});
 const former=await propose(f.config,{claim:'前の方針'}),old=await approve(f.config,former.candidateId,former.hash,{scope:'global'}),next=await propose(f.config,{claim:'次の方針',supersedes:old.knowledgeId!});
 const projectHash=async()=>hash((await f.vault.read(project))!),before=await projectHash();
 const cause=async(extra:Record<string,unknown>)=>{
  const p=await packet(f.config,{operation:'knowledge-approve',confirmed:true,...extra},'');expect((await ingest(f.config)).rejected).toBe(1);
  const read=async()=>intakeErrorSchema.parse(JSON.parse((await f.vault.read(`90_system/intake-errors/${hash(p.path)}.json`))!)),error=await read();
  expect(isIntakeRefusal(error)).toBe(true);expect(intakeErrorMessage(error)).toMatch(/候補|採用先/);
  await ingest(f.config);expect((await read()).updated_at).toBe(error.updated_at);
  return error.reason;
 };
 const own={candidate_id:f.id,candidate_hash:f.hash},refused=(c:string)=>({code:'knowledge-refused',cause:c});
 expect(await cause({...own,candidate_hash:'0'.repeat(64),scope:'global'})).toEqual(refused('changed'));
 await f.vault.write(project,`${await f.vault.read(project)}\n補足\n`);
 expect(await cause({...own,scope:'project',project_id:'hub',project_hash:before})).toEqual(refused('target-changed'));
 expect(await cause({candidate_id:next.candidateId,candidate_hash:next.hash,scope:'project',project_id:'hub',project_hash:await projectHash()})).toEqual(refused('scope-mismatch'));
 await reject(f.config,other.candidateId,other.hash);
 expect(await cause({candidate_id:other.candidateId,candidate_hash:other.hash,scope:'global'})).toEqual(refused('decided'));
 await correctInput(f.config,f.input.inputId,{source:'cli',occurredAt:'2026-11-01T02:00:00Z',text:'方針を再検討'});
 expect(await cause({...own,scope:'global'})).toEqual(refused('stale'));
});
test('根拠の訂正が未同期の間は断らずに待ち、届いたら方針にする',async()=>{
 const f=await aiCandidate(roots),fixed=await correctInput(f.config,f.input.inputId,{source:'cli',occurredAt:'2026-11-01T02:00:00Z',text:'正本はMarkdownとし、写しも残す'});
 const base={category:'decision-candidate' as const,summary:'保存方針',project_candidates:[],next_action_suggestions:[],extracted:{current:[],next:[],open:[]},knowledge_candidate:{kind:'decision' as const,claim:'正本はMarkdownとし、写しも残す',rationale:'復旧しやすい'},new_project_hint:null};
 await organize(f.config,new MockLlm([base]));
 const c=(await readReviewCandidates(f.config)).find(i=>i.status==='pending')!,path=(await readInputs(f.config)).find(i=>i.id===fixed.inputId)!.path,text=(await f.vault.read(path))!;expect(c.inputIds).toEqual([f.input.inputId,fixed.inputId]);
 await rm(await f.vault.path(path));await packet(f.config,{operation:'knowledge-approve',scope:'global',candidate_id:c.id,candidate_hash:c.candidateHash,confirmed:true},'');
 expect((await ingest(f.config)).rejected).toBe(1);await f.vault.create(path,text);
 expect((await ingest(f.config)).accepted).toBe(1);expect(await f.vault.files('30_knowledge')).toHaveLength(1);
});
