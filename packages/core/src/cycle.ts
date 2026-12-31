import { ingest,archiveIntake,type IntakeRunResult,type IntakeArchiveResult } from './intake.js';
import { backupStatus,readBackupChecks } from './backup-check.js';
import { organize,type OrganizeOptions,type OrganizeRunResult } from './organize.js';
import { rebuildDashboard } from './dashboard.js';
import { rebuildDigest } from './digest.js';
import { rebuildHistories,type HistoryWrite } from './history.js';
import { rebuildReferences,type ReferencesWrite } from './references.js';
import { collectGitDrafts,type CollectOutcome } from './git-drafts.js';
import { rebuildPeople,type PeopleWrite } from './people.js';
import { rebuildTags,type TagsWrite } from './tags.js';
import { nowItemsPath } from './item-resolutions.js';
import { readProjects,inspectProjects } from './projects.js';
import { nowActivitiesOutdated,nowOutcomeOutdated,projectCurrentsOutdated,rebuildNow } from './views.js';
import { runSynthesis,type SynthesisOutcome } from './synthesis.js';
import { runCurrentDrafts,type CurrentDraftOutcome } from './current-drafts.js';
import { applyFoldsOnce,runItemDedupe,type DedupeOutcome } from './item-dedupe.js';
import { answerPending,type AnswerPendingResult } from './ask.js';
import { researchPending,researchSettings,type ResearchPendingResult } from './research.js';
import type { ResearchAgent } from './research-agent.js';
import { userFacingError } from './error-message.js';
import { BACKGROUND_LOCK_WAIT_MS,Vault,waitingForLocks } from './storage.js';
import { markCycleFinished,markCycleStarted,type RunFailure,type RunFailurePart } from './run-status.js';
import type { HubConfig,LlmClient } from './types.js';
export interface CycleResult { intake:IntakeRunResult; organize:OrganizeRunResult; /** 現在地の下書き（モデルを呼んだ回だけ）。 */ currentDraft?:CurrentDraftOutcome|{error:string}; dashboard?:{path:string;conflict?:string}; digest?:{path:string;conflict?:string}; history?:HistoryWrite[]|{error:string}; references?:ReferencesWrite[]|{error:string}; git?:CollectOutcome; /** 似た行の判定（言い換えのまとめ）。モデルを呼んだときだけ入る。 */ dedupe?:DedupeOutcome|{error:string}; /** 週次の統合。設定で有効にしたときだけ入る。 */ synthesis?:SynthesisOutcome|{error:string}; /** 記録に聞くの答え待ちに答えた結果。答え待ちがあったときだけ入る。 */ ask?:AnswerPendingResult|{error:string}; /** 調べてまとめるの調べ待ちを調べた結果。設定で有効にし、調べ待ちがあったときだけ入る。 */ research?:ResearchPendingResult|{error:string}; /** 人ごとの見返し。人を登録しているときだけ入る。 */ people?:PeopleWrite[]|{error:string}; /** メモに書いた #タグ の一覧。書き直した・消したときだけ入る。 */ tags?:TagsWrite|{error:string}; /** 受け付けた古い依頼のまとめ。設定で有効にし、まとめたか止めたときだけ入る。 */ archive?:IntakeArchiveResult|{skipped:string}|{error:string}; dryRun:boolean }
export interface CycleExtras {
 /** 週次の統合に使うモデル。思考の深さを整理と分けるには、synthesisLlmConfigの設定で作ったクライアントを渡す。省略時は整理と同じllmを使う。 */ synthesisLlm?:LlmClient;
 /** 記録に聞くに使うモデル。出力の上限を答えに合わせるには、askLlmConfigの設定で作ったクライアントを渡す。省略時は整理と同じllmを使う。 */ askLlm?:LlmClient;
 /** 調べてまとめるに使うエージェント。省略時は調べず、調べ待ちのまま残す。記録との突き合わせにはaskLlm（省略時はllm）を使う。 */ researchAgent?:ResearchAgent;
 /** 週次の統合と受け付けた依頼のまとめに使う現在時刻（検証用）。 */ now?:Date;
}
/**
 * cycleの結果のまとめ（定期実行が、黙ってよいか・失敗として終わるかを決めるのに使う）。
 * - `empty`: 新しく処理したものも、本人に知らせる失敗・競合もない（`--quiet-empty`でNO_REPLYにしてよい）。
 * - `failed`: 失敗があった（終了コードを1にする）。受付の拒否・受付ロックを取れず依頼を処理しなかった回・整理の失敗・統合の失敗に加えて、問いへの答えの処理・作業記録の下書き・
 *   経緯・資料棚・人ごとの見返し・古い依頼のまとめが止まったときと、Gitへの記録に失敗したときも失敗にする（派生物なのでcycleは止めないが、
 *   黙って成功にしない）。個々の問いに答えられなかっただけ（ask.failed）は、結果を出すが失敗にはしない。
 *   似た行の判定（AI）の失敗も失敗にする（続けて失敗したときは間を空けて試すので、毎回の失敗にはならない）。
 * 答え待ちが上限で次の回に回っただけ・古い問いを片付けただけ・古い依頼をまとめただけの回は、知らせるものがないので空として扱う。
 */
export function cycleOutcome(result:CycleResult):{empty:boolean;failed:boolean}{
 const failures=cycleFailures(result),derivedFailed=failures.some(f=>(['ask','research','history','references','people','archive','git'] as RunFailurePart[]).includes(f.part));
 const synthesized=result.synthesis!==undefined&&('error' in result.synthesis||result.synthesis.ran);
 const deduped=result.dedupe!==undefined&&('error' in result.dedupe||result.dedupe.status==='failed'||result.dedupe.folded>0);
 const drafted=result.currentDraft!==undefined&&('error' in result.currentDraft||result.currentDraft.status==='failed'||result.currentDraft.drafted>0);
 const answered=(result.ask!==undefined&&!('error' in result.ask)&&(result.ask.answered>0||result.ask.failed>0))||(result.research!==undefined&&!('error' in result.research)&&(result.research.done>0||result.research.failed>0));
 // 試し実行（--dry-run）は何も処理しないので、受け付ける・整理する予定のものがあれば空とはしない。
 const planned=result.organize.dryRun&&(result.organize.inputIds.length>0||!!result.organize.recovered||result.intake.requestIds.length>0);
 const empty=!planned&&!result.intake.blocked&&!result.intake.accepted&&!result.intake.rejected&&!result.organize.processed&&!result.organize.failed
  &&!result.intake.conflicts.length&&!result.dashboard?.conflict&&!result.digest?.conflict&&!result.git?.created.length&&!synthesized&&!deduped&&!drafted&&!answered&&!derivedFailed;
 return{empty,failed:failures.length>0};
}
/** cycleの失敗を部分ごとに挙げる（cycleOutcomeのfailedと、動作状況の記録に使う）。 */
export function cycleFailures(result:CycleResult):RunFailure[]{
 const errored=(value:unknown)=>typeof value==='object'&&value!==null&&'error' in value,failures:RunFailure[]=[];
 if(result.intake.rejected)failures.push({part:'intake',count:result.intake.rejected});
 if(result.intake.blocked)failures.push({part:'intake-blocked'});
 if(result.organize.failed)failures.push({part:'organize',count:result.organize.failed});
 if(result.dedupe!==undefined&&('error' in result.dedupe||result.dedupe.status==='failed'))failures.push({part:'dedupe'});
 if(result.currentDraft!==undefined&&('error' in result.currentDraft||result.currentDraft.status==='failed'))failures.push({part:'current-draft'});
 if(result.synthesis!==undefined&&('error' in result.synthesis||(result.synthesis.ran&&result.synthesis.status==='failed')))failures.push({part:'synthesis'});
 for(const part of ['ask','research','history','references','people','archive'] as const)if(errored(result[part]))failures.push({part});
 if(result.git?.errors.length)failures.push({part:'git',count:result.git.errors.length});
 return failures;
}
/**
 * 受付の見張り（ingest --watch）などのWriterと重なったときは、相手が動いている間、待ち直す。
 * 見張りが問いに答えている間は整理用ロックが空かないので、1件の答えに掛かりうる時間（ask.timeoutSec）だけ長く待つ。
 * 整理用ロックを取る処理ごとに持ち時間を分ける（cycleがロックを放した間に見張りが次の問いに答え始めても、後の処理が時間切れにならないように）。
 */
const patient=<T>(config:HubConfig,fn:()=>Promise<T>)=>waitingForLocks(fn,BACKGROUND_LOCK_WAIT_MS+(config.ask.enabled?config.ask.timeoutSec*1000:0));
export async function runCycle(config:HubConfig,llm:LlmClient,options:OrganizeOptions={},extras:CycleExtras={}):Promise<CycleResult>{
 return patient(config,async()=>{
  if(options.dryRun)return cycle(config,llm,options,extras);
  // 動作状況（アプリが読む）を、終わりに書く。途中のエラーで止まった回も、失敗として書いてから投げ直す。
  const vault=new Vault(config),started=new Date();
  await markCycleStarted(vault,started);
  try{
   const result=await cycle(config,llm,options,extras);
   await markCycleFinished(vault,started,{failures:cycleFailures(result),counts:{accepted:result.intake.accepted,organized:result.organize.processed}});
   return result;
  }catch(error){await markCycleFinished(vault,started,{failures:[{part:'stopped',message:userFacingError(error).slice(0,500)}],counts:null});throw error;}
 });
}
async function cycle(config:HubConfig,llm:LlmClient,options:OrganizeOptions,extras:CycleExtras):Promise<CycleResult>{
 const intake=await ingest(config,{dryRun:options.dryRun});
 // 設定で有効にしたときだけ、受け付けてから日数の過ぎた依頼をまとめる。HOMEの件数に反映するよう、生成より前に行う。失敗してもcycleは止めない。
 let archive:CycleResult['archive'];
 if(!options.dryRun&&config.intake?.archiveAfterDays)try{archive=await autoArchive(config,extras.now);}catch(error){archive={error:userFacingError(error)};}
 // 不正なプロジェクト定義があるときはモデルを呼ばず、HOMEに不正な箇所を示してから止める。
 if((await inspectProjects(config)).issues.length){if(!options.dryRun)await rebuildDashboard(config);await readProjects(config);}
 const organized=await organize(config,llm,options);
 // HOMEがふりかえりへリンクできるよう、REVIEW.mdを先に生成する。
 if(options.dryRun)return{intake,organize:organized,dryRun:true};
 // 旧版で生成したNOWには項目一覧がないため、一覧のないプロジェクトだけNOWを作り直す。
 const vault=new Vault(config);
 // 望む結果を手で書き換えたプロジェクトと、定例の回・項目を最後に完了した日時や現在地を書いた日時がNOWと合わないプロジェクト（その欄を書く前の版のNOW）も作り直す（モデルは呼ばない）。
 const nowProjects=await readProjects(config),currentsOutdated=await projectCurrentsOutdated(vault,nowProjects),movesOutdated=await nowActivitiesOutdated(vault,nowProjects);
 for(const project of nowProjects)if(currentsOutdated.has(project.id))await rebuildNow(config,project.id);
 else if(await vault.read(`10_projects/${project.id}/NOW.md`)!==undefined&&(await vault.read(nowItemsPath(project.id))===undefined||await nowOutcomeOutdated(vault,project)||movesOutdated.has(project.id)))await rebuildNow(config,project.id);
 // ほぼ同じ行のまとめ。まとめを知らない版で作ったNOWを1回だけ作り直し（同じ文面のまとめ）、新しい行があれば言い換えをモデルに判定させる。
 // 一覧の作り直しの後・HOMEの生成の前に行う。失敗してもcycleは止めない（見せた記録を残さず、次の回にもう一度渡す）。
 let dedupe:CycleResult['dedupe'];
 try{await applyFoldsOnce(config,extras.now);const done=await runItemDedupe(config,llm,extras.now?{now:extras.now}:{});if(done.ran)dedupe=done;}catch(error){dedupe={error:userFacingError(error)};}
 // メモの増えたプロジェクトの現在地の下書き。モデルを呼ぶのは週に1回まで。失敗してもcycleは止めない（次は間隔の後）。
 let currentDraft:CycleResult['currentDraft'];
 try{const done=await patient(config,()=>runCurrentDrafts(config,llm,extras.now?{now:extras.now}:{}));if(done.ran)currentDraft=done;}catch(error){currentDraft={error:userFacingError(error)};}
 // 設定で有効にしたときだけ、間隔ごとに週次の統合を実行する。同じcycleのふりかえりとHOMEに出せるよう、整理の後・生成の前に行う。失敗してもcycleは止めない。
 let synthesis:CycleResult['synthesis'];
 if(config.synthesis.enabled)try{synthesis=await patient(config,()=>runSynthesis(config,extras.synthesisLlm??llm,{...(extras.now?{now:extras.now}:{}),retryFailed:options.retryFailed===true}));}catch(error){synthesis={error:userFacingError(error)};}
 // アプリから届いた問い（記録に聞く）に答える。整理の後に行い、今回整理したメモも根拠にする。根拠に加わりうるメモの受付や整理がまだなら、次のcycleまで待つことがある。失敗してもcycleは止めない。
 let ask:CycleResult['ask'];
 if(config.ask.enabled)try{const answered=await patient(config,()=>answerPending(config,extras.askLlm??llm,extras.now?{now:extras.now}:{}));if(answered.answered||answered.failed||answered.waiting||answered.removed)ask=answered;}catch(error){ask={error:userFacingError(error)};}
 // 設定で有効にしたときだけ、コミット履歴から下書きを作ってHOMEに載せる。失敗してもcycleは止めない。
 let git:CollectOutcome|undefined;
 if(config.git.enabled)try{git=await collectGitDrafts(config);}catch(error){git={created:[],skipped:[],errors:[{projectId:'*',repo:'*',error:error instanceof Error?error.message:String(error)}]};}
 // 経緯は本文が変わったプロジェクトだけ書き換える。HOMEが手で変えたHISTORY.mdを示せるよう、HOMEより先に作る。
 const digest=await rebuildDigest(config);
 // 経緯は派生の読み物なので、作れなくてもHOMEの生成とcycleは止めない（失敗はcycleの結果とdoctorで示す）。
 let history:HistoryWrite[]|{error:string};
 try{history=(await rebuildHistories(config)).filter(h=>h.written||h.stopped);}catch(error){history={error:error instanceof Error?error.message:String(error)};}
 // 資料棚も派生の読み物。資料のあるプロジェクトだけに作り、作れなくてもcycleは止めない。
 let references:ReferencesWrite[]|{error:string};
 try{references=(await rebuildReferences(config)).filter(r=>r.written||r.stopped);}catch(error){references={error:error instanceof Error?error.message:String(error)};}
 // 人ごとの見返しも派生の読み物。人を登録していなければ何も作らず、作れなくてもcycleは止めない。
 let people:PeopleWrite[]|{error:string}|undefined;
 try{const written=(await rebuildPeople(config)).filter(p=>p.written||p.stopped||p.removed);if(written.length)people=written;}catch(error){people={error:error instanceof Error?error.message:String(error)};}
 // タグの一覧もアプリが読む派生物。作れなくてもcycleは止めない。
 let tags:CycleResult['tags'];
 try{const written=await rebuildTags(config,extras.now);if(written.written||written.removed)tags=written;}catch(error){tags={error:error instanceof Error?error.message:String(error)};}
 const dashboard=await rebuildDashboard(config);
 // アプリから届いた調べてまとめるの依頼を調べる。設定で有効にしたときだけ。1件で数分かかるので、HOMEなどを作り終えてから行う。失敗してもcycleは止めない。
 let research:CycleResult['research'];
 if(researchSettings(config).enabled&&extras.researchAgent)try{const agent=extras.researchAgent,done=await patient(config,()=>researchPending(config,agent,extras.askLlm??llm,extras.now?{now:extras.now}:{}));if(done.done||done.failed||done.waiting||done.removed)research=done;}catch(error){research={error:userFacingError(error)};}
 return{intake,organize:organized,dashboard,digest,history,references,...(people?{people}:{}),...(tags?{tags}:{}),...(archive?{archive}:{}),...(dedupe?{dedupe}:{}),...(currentDraft?{currentDraft}:{}),...(git?{git}:{}),...(synthesis?{synthesis}:{}),...(ask?{ask}:{}),...(research?{research}:{}),dryRun:false};
}

/**
 * 設定で有効にしたまとめ。まとめは依頼の本文と受領記録をVaultの中へ写してから消すが、念のため、確かめた復元点が
 * 設定の日数（backup.verifyMaxAgeDays）より新しいときだけ行う。まとめたものも止めた理由もなければundefined。
 */
async function autoArchive(config:HubConfig,now?:Date):Promise<CycleResult['archive']>{
 const status=backupStatus(config,(await readBackupChecks(new Vault(config))).records,now);
 // 最後の確認で復元できなかったときは、それより前の復元点が新しくてもまとめない。
 if(status.latest?.status==='failed'||!status.restorePoint||status.restorePointAgeDays!>(config.backup?.verifyMaxAgeDays??7))return{skipped:'確かめた復元点がないか古いか、最後の確認で復元できなかったため、受け付けた依頼をまとめませんでした（`ctx backup verify`の後にまとめます）'};
 const result=await archiveIntake(config,now?{now}:{});
 return result.archived||result.cleaned?result:undefined;
}
