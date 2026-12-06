import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup,packet } from './workflow-fixtures.js';
import { runCycle } from '../src/cycle.js';
import { MockLlm } from '../src/llm.js';
import { readInputs } from '../src/capture.js';
const roots:string[]=[];afterEach(async()=>{await Promise.all(roots.splice(0).map(p=>rm(p,{recursive:true,force:true})));});
test('受付から整理とHOMEまで実行し再送で原文を増やさない',async()=>{
 const{config,vault}=await workflowSetup(roots);await packet(config);const run=await runCycle(config,new MockLlm());expect(run.intake.accepted).toBe(1);expect(run.organize.processed).toBe(1);expect(await vault.read('HOME.md')).toContain('整理済み');await runCycle(config,new MockLlm());expect(await readInputs(config)).toHaveLength(1);
});
test('cycleのdry-runは原文・処理記録・HOMEを書かない',async()=>{
 const{config,vault}=await workflowSetup(roots);await packet(config);await runCycle(config,{complete:async()=>{throw new Error('モデルは禁止');}},{dryRun:true});expect(await readInputs(config)).toHaveLength(0);expect(await vault.files('90_system/intake')).toHaveLength(0);expect(await vault.read('HOME.md')).toBeUndefined();
});
test('cycleの結果のまとめは、派生物を作れなかった回を黙って成功にせず、片付けだけの回は空として扱う',async()=>{
 const{cycleOutcome}=await import('../src/cycle.js');
 const{config}=await workflowSetup(roots);
 // 何も届いていない回は空（--quiet-emptyでNO_REPLY）。
 const idle=await runCycle(config,new MockLlm());
 expect(cycleOutcome(idle)).toEqual({empty:true,failed:false});
 // 経緯・資料棚・人ごとの見返し・古い依頼のまとめ・問いへの答えが作れなかった回と、作業記録の下書きを集められなかった回は、結果を出して失敗で終わる。
 for(const broken of [{history:{error:'経緯を作れません'}},{references:{error:'資料棚を作れません'}},{people:{error:'人ごとの見返しを作れません'}},{archive:{error:'まとめられません'}},{ask:{error:'答えられません'}},{git:{created:[],skipped:[],errors:[{projectId:'hub',repo:'app',error:'読めません'}]}}])
  expect(cycleOutcome({...idle,...broken}),JSON.stringify(broken)).toEqual({empty:false,failed:true});
 // 問いに答えた（答えを作れなかった問いを含む）回は知らせる。失敗の理由はアプリの問いの画面に出るので、cycleの失敗にはしない。
 expect(cycleOutcome({...idle,ask:{answered:1,failed:0,waiting:0,limited:false,removed:0}})).toEqual({empty:false,failed:false});
 expect(cycleOutcome({...idle,ask:{answered:0,failed:1,waiting:0,limited:false,removed:0}})).toEqual({empty:false,failed:false});
 // 上限で次の回に回っただけ・古い問いや依頼を片付けただけ・まとめを見送っただけの回は、知らせるものがないので空。
 expect(cycleOutcome({...idle,ask:{answered:0,failed:0,waiting:2,limited:true,removed:3}})).toEqual({empty:true,failed:false});
 expect(cycleOutcome({...idle,archive:{skipped:'受付の途中の依頼があります'}})).toEqual({empty:true,failed:false});
 // 試し実行（--dry-run）で整理・受付の予定があれば空にしない（予定がなければ空）。
 expect(cycleOutcome({...idle,organize:{...idle.organize,dryRun:true,inputIds:['IN-01JZ0000000000000000000000']}})).toEqual({empty:false,failed:false});
 expect(cycleOutcome({...idle,organize:{...idle.organize,dryRun:true}})).toEqual({empty:true,failed:false});
 // 受付の拒否・整理の失敗は、これまでどおり失敗。
 expect(cycleOutcome({...idle,intake:{...idle.intake,rejected:1}})).toEqual({empty:false,failed:true});
 expect(cycleOutcome({...idle,organize:{...idle.organize,failed:1}})).toEqual({empty:false,failed:true});
});
