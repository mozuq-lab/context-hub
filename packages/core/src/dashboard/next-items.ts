import { usesAreas } from '../areas.js';
import { readAreaVocabulary } from '../client-preferences.js';
import { readPolicies } from '../policies.js';
import { readItemResolutions,activeResolutions,readNowItems,UNASSIGNED_SCOPE,type NowItem } from '../item-resolutions.js';
import { effortLabel,type ItemEffort } from '../item-efforts.js';
import { stepsLabel,type ItemStepsValue } from '../item-steps.js';
import { progressTouched, type NowItemProgress } from '../item-progress.js';
import { blockSettled,locatePrerequisite,prerequisiteLists,prerequisiteState,type NowItemAfter } from '../item-blocks.js';
import { readItemSomedays,orphanedSomedays } from '../item-somedays.js';
import { awaitingRound,dueNotes,duePlacement,effectiveSchedules,firmnessOf,readItemSchedules,repeatOfListed,scheduleBucket,scheduleLabel,type DuePlacement } from '../item-schedules.js';
import { lifecycleOf,projectStatusLabels } from '../project-status.js';
import { mergeTargets } from '../projects.js';
import { dateLabel,personMoveLabels,projectActivity } from '../views.js';
import { actionSource,movedActionIds } from '../actions.js';
import { UNASSIGNED_TITLE } from '../unassigned-actions.js';
import type { WaitReply } from '../item-wait-replies.js';
import type { CalendarItem } from '../calendar.js';
import type { EffectiveInput } from '../effective-inputs.js';
import type { Vault } from '../storage.js';
import type { HubConfig, Project } from '../types.js';
import { dueLoad,dueLoadSettings,type DueLoadEntry } from '../item-load.js';
import { metricSummaryLabel,projectMetricSummaries,readMetricValues,readProjectMetrics,type MetricValue,type ProjectMetricsRecord } from '../project-metrics.js';
import { concernCountLabel,latestConcerns,readProjectConcerns,type ProjectConcernsRecord } from '../project-concerns.js';
import { latestMilestones,milestoneSummary,milestoneSummaryLabel,readProjectMilestones,type ProjectMilestonesRecord } from '../project-milestones.js';
import { DAY,NEXT_PER_PROJECT,clip as clipText,daysSince,plain } from './shared.js';
import { inspectPeople } from '../people.js';
import type { NowItemPromise } from '../item-promises.js';
import type { NowItemDelegation } from '../item-delegations.js';
import type { NowItemQuestion } from '../item-question-fields.js';
import { questionWaiting } from '../item-questions.js';
import { todayIn } from '../day-rule.js';

/** 「プロジェクト未定」の項目一覧を返す関数の結果。HOMEは作り直した結果を、読み取りだけの呼び出し元は書いてある一覧を渡す。 */
export interface UnassignedSource { items: { items: NowItem[] } }
/** HOMEの「次の一手」「連絡待ち」「先待ち」「プロジェクト一覧」と期日のカレンダーに使う、プロジェクトと項目を読んだ結果。 */
export type NextItems<U extends UnassignedSource = UnassignedSource> = Awaited<ReturnType<typeof collectNextItems<U>>>;

/**
 * 進行中のプロジェクトの項目と、プロジェクト未定の行動を読み、HOMEの欄ごとに振り分ける（記録は書かない）。
 * プロジェクト未定の一覧は、プロジェクトを読み終えてから{@link unassigned}で受け取る（HOMEはここで作り直して書く）。
 * hideは、項目の本文を抜粋する前にかける処理（別のAIへ渡すときの秘密情報の伏せ字）。切ってから伏せると、途中で切れた値が検出されずに残る。
 */
export async function collectNextItems<U extends UnassignedSource>(config:HubConfig,vault:Vault,{clock,projects,effective,unassigned,hide}:{clock:Date;projects:Project[];effective:EffectiveInput[];unassigned:()=>Promise<U>;hide?:(text:string)=>string}){
 const clip=(s:string,n?:number)=>clipText(hide?hide(s):s,n);
 /** NOW項目の記録を読めないプロジェクトのID（nextUnreadの名前と同じ順）。 */
 const nextUnreadIds:string[]=[];
 const listed:{row:string;at:number;group:'active'|'stale'|'inactive'|'merged';area?:string}[]=[];
 // 本人が統合したプロジェクト。入力・完了報告・日付は統合先のものとして読み替えているので、一覧では統合先を示すだけにする。
 const mergedInto=mergeTargets(projects);
 // 本人が付けた領域。1つでも付いていれば、プロジェクト一覧を領域ごとにまとめ、各行と次の一手に領域を示す（並びは本人が決めた語彙の順）。
 const areaMode=usesAreas(projects.filter(p=>!mergedInto.has(p.id))),areaVocabulary=areaMode?await readAreaVocabulary(vault):[],areaTag=(p:{area?:string})=>areaMode&&p.area?`（${plain(p.area)}）`:'';
 const nextGroups:{at:number;id:string;rows:string[]}[]=[],nextProblems:string[]=[],nextUnread:string[]=[];
 // 本人が付けた期日・見直す日。期日が7日以内の項目はプロジェクトをまたいで前に出し、見直す日が先の項目はたたむ。
 const today=todayIn(config,clock),schedules=await readItemSchedules(vault);
 // 「いつかやる」の記録。期日の記録と同じく、片付いた項目の記録は外れたものとして示さないので、どちらかがあれば完了・解決の記録を読む
 // （期日の記録が1件もないVaultで、「いつかやる」にある間に片付けた項目を「外れた項目」に出さない）。
 const somedayRecords=(await readItemSomedays(vault)).records,somedayOrphans:string[]=[];
 const resolutionRecords=schedules.records.length||somedayRecords.length?await readItemResolutions(vault):[];
 const dated:{bucket:DuePlacement;due:string;id:string;row:string}[]=[],orphaned:string[]=[];let resting=0;
 // 次の回を待っている定例の期日（繰り返しがあり、期日が今日より後）。期日の欄とプロジェクトごとの一覧には出さず、件数と最も近い回だけを示す。
 const routines:string[]=[];
 // 本人が連絡待ちの印を付けた項目。「次の一手」の一覧・期日の欄・休ませている件数から外し、「連絡待ち」の欄にまとめる。
 // 見直す日が来た連絡待ちは、「次の一手」の先頭に連絡待ちの確認として出す。相手の名前はHOMEとアプリにだけ示す（NOWには載せない）。
 const waiting:{since:string;id:string;key:string;place:string;text:string;who?:string;dates:string;check:boolean}[]=[];
 // 本人が「取りかかり中」の印を付けた次の一手。「次の一手」の一覧・期日の欄から外し、「次の一手」の先頭の「取りかかり中」にまとめる（期日は行に添える）。
 // ひとことはHOMEとアプリにだけ示す（NOWには載せない）。連絡待ち・いつかやる・先待ちの項目には付けられないが、付けた後にそうなった項目はそちらを優先する。
 const progressing:{updated:string;id:string;place:string;text:string;progress:NowItemProgress&{worked?:string};dates:string}[]=[];
 // 本人が「AIに任せる」の印を付けた項目。「次の一手」の一覧・期日の欄・連絡待ち・取りかかり中・先待ちから外し、「次の一手」の先頭の「AIに任せた」にまとめる（期日は行に添える）。
 // 相手とひとことはHOME・アプリ・MCPのcontexthub_delegatedにだけ示す（NOWには載せない）。workedは作業したAIが作業要約で最後に名指しした日、questionは任されたAIからの質問（答えを待っているものは「AIからの質問」にも出す）。
 const delegated:{since:string;id:string;place:string;text:string;delegation:NowItemDelegation;worked?:string;question?:NowItemQuestion;dates:string}[]=[];
 // 休止中のプロジェクトの、答えを待っているAIからの質問。休止中でもAIは任された項目を受け取れるので、質問だけは示す（ほかの欄には出さない）。
 const pausedQuestions:typeof delegated=[];
 // 本人が「頼まれたこと」の印を付けた項目。「次の一手」の一覧からは外し、「頼まれたこと」の欄にまとめる（期日の欄・取りかかり中などには今までどおり出す）。
 // 相手はHOMEとアプリにだけ示す（NOWには載せない）。dueは返すと言った日（項目の期日）。
 const promised:{since:string;due:string|null;id:string;place:string;text:string;promise:NowItemPromise;dates:string}[]=[];
 // 行動に引き取った行の項目キー。その行の日付は行動へ引き継ぐ（置き場が違っても）ため、元の置き場で付け直しを求めない。
 const takenKeys=new Set<string>();
 for(const unit of effective){const key=actionSource(unit.chain.root)?.key;if(key)takenKeys.add(key);}
 // 別の置き場へ移した行動の記録（文面を直す前の文面のものを含む）。効いていた記録は移した先へ写してあり、元の行動は一覧から外れるので、付け直しを求めない。
 const movedInputs=movedActionIds(effective.map(u=>u.chain.root));
 // カレンダーに書き出す、進行中のプロジェクトの日付付きの項目（HOMEの「次の一手」と同じ範囲）。
 const calendarItems:CalendarItem[]=[];
 // 期日が重なる日を数える項目（連絡待ち・いつかやるを除く、期日のある項目。取りかかり中・先待ちの項目も期日は来るので数える）。
 const loadEntries:DueLoadEntry[]=[];
 // 本人が「先に済ませること」を付けた項目。先の項目が残っていれば「次の一手」の一覧・期日の欄から外して「先待ち」にまとめ、
 // すべて片付いた（見当たらないものを含む）項目は「次の一手」の先頭の「動けるようになった項目」に示す。先の項目の状態は、いまの項目一覧と完了・外す記録から決める。
 // 本人が置いたプロジェクトの節目。進行中のプロジェクトの行と「次の一手」の見出しに今の節目までの残りを添え、今の節目に入れた項目を先に並べる。記録を読めなくてもHOMEは作る（不正は「失敗と競合」に示す）。
 let milestoneRecords:ProjectMilestonesRecord[]=[];
 try{milestoneRecords=(await readProjectMilestones(vault)).records;}catch{/* 上のとおり。 */}
 let metricRecords:ProjectMetricsRecord[]=[],metricValues:MetricValue[]=[];
 try{metricRecords=(await readProjectMetrics(vault)).records;metricValues=(await readMetricValues(vault)).records;}catch{/* 上のとおり。 */}
 let concernRecords:ProjectConcernsRecord[]=[];
 try{concernRecords=(await readProjectConcerns(vault)).records;}catch{/* 上のとおり。 */}
 /** プロジェクトごとの節目のまとめの1行（節目がなければ空）。 */
 const milestoneLabels=new Map<string,string>();
 const prerequisites=await prerequisiteLists(vault,[...projects.map(p=>p.id),UNASSIGNED_SCOPE]);
 const blocked:{at:number;id:string;row:string}[]=[],ready:{at:number;id:string;row:string}[]=[];
 const placeTitle=(scope:string)=>scope===UNASSIGNED_SCOPE?UNASSIGNED_TITLE:plain(projects.find(p=>p.id===scope)?.title??scope);
 const blockNote=(owner:string,after:NowItemAfter)=>{
  const states=after.items.map(a=>({a,state:prerequisiteState(a,prerequisites.lists,prerequisites.resolutions,prerequisites.targets)}));
  const name=(a:NowItemAfter['items'][number])=>{const scope=locatePrerequisite(a,prerequisites.lists,prerequisites.targets).scope;return`「${clip(a.text,60)}」${scope===owner?'':`（${placeTitle(scope)}）`}`;};
  const open=states.filter(x=>x.state==='open'),missing=states.filter(x=>x.state==='missing');
  return{settled:blockSettled(states.map(x=>x.state)),text:open.length?`先に: ${open.map(x=>name(x.a)).join('、')}`:`先の${states.filter(x=>x.state!=='missing').map(x=>name(x.a)).join('、')||'項目'}が片付きました${missing.length?`（${missing.map(x=>name(x.a)).join('、')}は見当たりません。付け直すか、印を外してください）`:''}`};
 };
 for(const project of projects){
  const now=`10_projects/${project.id}/NOW.md`,target=await vault.read(now)!==undefined?now:`10_projects/${project.id}/project.md`;
  const mergeTarget=projects.find(p=>p.id===mergedInto.get(project.id));
  if(mergeTarget){
   // 統合元のプロジェクト限定の方針は統合先へ移さない。残っていれば件数を示し、必要なものを統合先で採用し直せるようにする。
   let policies=0;try{policies=(await readPolicies(config,project.id)).project.length;}catch{/* 方針の不整合は別に示す。 */}
   const targetNow=`10_projects/${mergeTarget.id}/NOW.md`,targetPath=await vault.read(targetNow)!==undefined?targetNow:`10_projects/${mergeTarget.id}/project.md`;
   listed.push({row:`- [${plain(project.title)}](10_projects/${project.id}/project.md) — ${project.id} / 統合先: [${plain(mergeTarget.title)}](${targetPath})（${mergeTarget.id}）${policies?` / このプロジェクト限定の方針 ${policies}件は統合先に適用されません（[POLICY.md](10_projects/${project.id}/POLICY.md)。必要なものは統合先で採用し直してください）`:''}`,at:Number.NEGATIVE_INFINITY,group:'merged'});
   continue;
  }
  // 最近動いた順と停滞は、最終根拠と、定例の回を最後に完了した日時の新しいほうで判断する（メモを書かずに定例をこなしているプロジェクトを停滞としない）。項目の完了・現在地の記入も動きに数える。
  const lifecycle=lifecycleOf(project),activity=await projectActivity(vault,project.id),last=activity.evidence,at=activity.latest?Date.parse(activity.latest):Number.NEGATIVE_INFINITY;
  const stale=lifecycle==='active'&&activity.latest!==undefined&&clock.getTime()-at>config.retrieve.staleDays*DAY;
  const label=projectStatusLabels[lifecycle]+(project.status===lifecycle?'':`（${plain(project.status)}）`);
  const routine=activity.occurrence&&(!last||Date.parse(activity.occurrence)>Date.parse(last))?` / 定例の完了: ${dateLabel(activity.occurrence,config.timezone)}（${daysSince(activity.occurrence,clock)}日前）`:'';
  const moved=activity.moved?` / ${personMoveLabels[activity.moved.by]}: ${dateLabel(activity.moved.at,config.timezone)}（${daysSince(activity.moved.at,clock)}日前）`:'';
  const evidence=(last?` / 最終根拠: ${dateLabel(last,config.timezone)}（${daysSince(last,clock)}日前）`:'')+routine+moved;
  listed.push({row:`- [${plain(project.title)}](${target}) — ${project.id} / ${label}${areaMode&&project.area?` / 領域: ${plain(project.area)}`:''}${evidence}${target===now?'':' / NOW未生成・根拠未登録'}`,at,group:lifecycle!=='active'?'inactive':stale?'stale':'active',...(project.area?{area:project.area}:{})});
  // 本人が追っている数字（今の値・目標・7日の変化・見込み）。進行中のプロジェクトにだけ添える。
  if(lifecycle==='active'){const metrics=projectMetricSummaries(metricRecords,metricValues,project.id,today,config);if(metrics.length)listed.at(-1)!.row+=` / 数字: ${metrics.map(m=>plain(metricSummaryLabel(m))).join('・')}`;
   // 本人が見張っている懸念の件数（重さ「大」の数）。中身はプロジェクトの画面と`ctx project concern`で見る。
   const concerns=concernCountLabel(latestConcerns(concernRecords,project.id)?.concerns??[]);if(concerns)listed.at(-1)!.row+=` / ${concerns}`;}
  if(lifecycle==='paused'&&target===now)try{
   for(const i of (await readNowItems(vault,project.id))?.items??[])if(i.resolution===null&&!i.someday&&i.delegation&&questionWaiting(i))
    pausedQuestions.push({since:i.delegation.since,id:project.id,place:`[${plain(project.title)}](${now})（休止中）`,text:`${i.section==='next'?'次の一手: ':i.label?'':'未解決: '}${clip(i.label+i.text)}`,delegation:i.delegation,question:i.question,dates:''});
  }catch{nextProblems.push(`- [NOW項目の記録が不正です](90_system/now-items/${project.id}.json)`);}
  // 進行中のプロジェクトの、本人が完了と報告していない次の一手。NOWと同時に書かれる項目一覧から読む。
  if(lifecycle==='active'&&target===now)try{
   const list=await readNowItems(vault,project.id);
   // 旧版のNOWには項目一覧がない。次のcycleで作り直すまで「次の一手なし」と誤解させないよう分けて示す。
   if(!list){nextUnread.push(project.title);nextUnreadIds.push(project.id);continue;}
   const milestones=latestMilestones(milestoneRecords,project.id)?.milestones??[],summary=milestoneSummary(milestones,list.items,today);
   if(summary){const label=milestoneSummaryLabel(summary);milestoneLabels.set(project.id,label);const row=listed.at(-1)!;row.row+=` / ${plain(label)}`;}
   const front=new Set<string>(),{byKey:scheduled,orphaned:loose}=effectiveSchedules(schedules.records,project.id,list.items,activeResolutions(resolutionRecords,project.id));
   for(const i of list.items){
    // 「いつかやる」へ移した項目は、次の一手の一覧・期日の欄・連絡待ち・カレンダーのどれにも出さず、「いつかやる」の欄にだけ載せる。
    if(i.resolution===null&&i.someday){front.add(i.key);continue;}
    const schedule=i.resolution===null?scheduled.get(i.key):undefined;
    if(i.resolution===null&&i.promise){front.add(i.key);promised.push({since:i.promise.since,due:schedule?.due??null,id:project.id,place:`[${plain(project.title)}](${now})`,text:`${i.section==='next'?'次の一手: ':i.label?'':'未解決: '}${clip(i.label+i.text)}`,promise:i.promise,dates:[schedule?scheduleLabel(schedule):'',i.effort?effortLabel(i.effort):''].filter(Boolean).join('・')});}
    // AIに任せた項目は、連絡待ち・取りかかり中・先待ちより「AIに任せた」を優先する（今は本人の手を離れているため）。
    const handed=i.resolution===null&&!!i.delegation;
    if(handed&&i.delegation){front.add(i.key);delegated.push({since:i.delegation.since,id:project.id,place:`[${plain(project.title)}](${now})`,text:`${i.section==='next'?'次の一手: ':i.label?'':'未解決: '}${clip(i.label+i.text)}`,delegation:i.delegation,...(i.worked?{worked:i.worked.on}:{}),...(i.question?{question:i.question}:{}),dates:[schedule?scheduleLabel(schedule):'',i.steps?clip(stepsLabel(i.steps),80):''].filter(Boolean).join('・')});}
    // 先に済ませることが付いた項目（連絡待ちの項目は連絡待ちとして扱う）。
    const block=i.resolution===null&&!handed&&!i.waiting&&i.after?blockNote(project.id,i.after):undefined;
    // 取りかかり中の項目は、先に済ませることが片付いていれば取りかかり中の欄に出す（先待ちの間は先待ちとして扱う）。
    const working=i.resolution===null&&!handed&&!!i.progress&&!i.waiting&&!(block&&!block.settled);
    if(block&&!working){front.add(i.key);(block.settled?ready:blocked).push({at,id:project.id,row:`- [${plain(project.title)}](${now}) ${i.section==='next'?'次の一手: ':i.label?'':'未解決: '}${clip(i.label+i.text)}（${block.text}${schedule?`・${scheduleLabel(schedule)}`:''}）`});}
    if(working&&i.progress){front.add(i.key);progressing.push({updated:i.progress.updated,id:project.id,place:`[${plain(project.title)}](${now})`,text:`次の一手: ${clip(i.label+i.text)}`,progress:{...i.progress,...(progressTouched(i)?{worked:progressTouched(i)!}:{})},dates:[schedule?scheduleLabel(schedule):'',i.effort?effortLabel(i.effort):'',i.steps?clip(stepsLabel(i.steps),80):''].filter(Boolean).join('・')});}
    // 頼まれたことにも連絡待ちにも印がある項目は、「頼まれたこと」にだけ寄せる（返すのは自分なので）。
    if(i.resolution===null&&!handed&&!i.promise&&i.waiting){front.add(i.key);waiting.push({since:i.waiting.since,id:project.id,key:i.key,place:`[${plain(project.title)}](${now})`,text:`${i.section==='next'?'次の一手: ':i.label?'':'未解決: '}${clip(i.label+i.text)}`,...(i.waiting.who?{who:i.waiting.who}:{}),dates:schedule?scheduleLabel(schedule):'',check:schedule?.review_after!=null&&schedule.review_after<=today});}
    if(!schedule)continue;
    if(schedule.due&&!i.waiting)loadEntries.push({scope:project.id,key:i.key,section:i.section,text:clip(i.label+i.text),due:schedule.due,repeat:schedule.repeat??null,effort:i.effort,firm:schedule.firmness==='firm'});
    calendarItems.push({projectId:project.id,projectTitle:project.title,itemKey:i.key,section:i.section,text:i.label+i.text,due:schedule.due,reviewAfter:schedule.review_after,firmness:firmnessOf(schedule),scheduledAt:schedule.created_at});
    // 連絡待ちは期日の欄にも、見直す日まで休ませている件数にも入れない（「連絡待ち」の欄で日付と一緒に示す）。先に済ませることが付いた項目も同じ。
    if(i.waiting||block||i.progress||handed)continue;
    const {bucket,hidden}=scheduleBucket(schedule,today);
    if(hidden){resting++;front.add(i.key);}
    else if(awaitingRound(schedule,today)){routines.push(schedule.due!);front.add(i.key);}
    else if(bucket==='overdue'||bucket==='today'||bucket==='week'){front.add(i.key);dated.push({bucket:duePlacement(bucket,firmnessOf(schedule)),due:schedule.due!,id:project.id,row:`- 期日 ${schedule.due}${dueNotes(schedule)} — [${plain(project.title)}](${now}) ${i.section==='next'?'次の一手: ':i.label?'':'未解決: '}${clip(i.label+i.text)}${schedule.review_after?`（見直す日 ${schedule.review_after}）`:''}${i.effort?`（${effortLabel(i.effort)}）`:''}${i.steps?`（${clip(stepsLabel(i.steps),80)}）`:''}`});}
   }
   // NOWから外れ、同じ本文の項目もない日付は黙って移さず、付け直しを促す（同じ本文の項目には引き継ぐ）。
   for(const s of loose)if(!takenKeys.has(s.item_key)&&!movedInputs.has(s.input_id))orphaned.push(`- [${plain(project.title)}](${now}): ${clip(s.text)}（${scheduleLabel(s)}） / key ${s.item_key}`);
   // 「いつかやる」へ移した項目がNOWから外れたときも、黙って消さずに示す（AIの行は言い回しが変わることがある）。
   for(const s of orphanedSomedays(somedayRecords,project.id,list.items,activeResolutions(resolutionRecords,project.id)))if(!takenKeys.has(s.item_key)&&!movedInputs.has(s.input_id))somedayOrphans.push(`- [${plain(project.title)}](${now}): ${clip(s.text)}（移した日 ${s.someday!.since}） / ${project.id} ${s.item_key}`);
   // 今の節目に入れた項目を先に並べる（同じ順位の中は項目一覧の順）。
   const currentMilestone=summary?.current?.id;
   const items=list.items.filter(i=>i.section==='next'&&i.resolution===null&&!front.has(i.key)).map((i,n)=>({i,n})).sort((a,b)=>Number(b.i.milestone?.milestone===currentMilestone&&!!currentMilestone)-Number(a.i.milestone?.milestone===currentMilestone&&!!currentMilestone)||a.n-b.n).map(x=>x.i);
   // 本人が付けた手間の目安も、日付と並べて行末に示す（NOWの項目一覧に載っている）。
   // 本人が分けた手順は、今の1歩を添える（すべて終えたときは完了を確かめるよう促す）。
   const later=(i:{key:string;effort?:ItemEffort;steps?:ItemStepsValue})=>{const s=scheduled.get(i.key),label=[s?scheduleLabel(s):'',i.effort?effortLabel(i.effort):'',i.steps?clip(stepsLabel(i.steps),80):''].filter(Boolean).join('・');return label?`（${label}）`:'';};
   if(items.length)nextGroups.push({at,id:project.id,rows:[`- [${plain(project.title)}](${now})${areaTag(project)}${stale?'（停滞）':''}${milestoneLabels.has(project.id)?` — ${plain(milestoneLabels.get(project.id)!)}`:''}`,...items.slice(0,NEXT_PER_PROJECT).map(i=>`  - ${clip(i.label+i.text)}${currentMilestone&&i.milestone?.milestone===currentMilestone?'（今の節目）':''}${later(i)}${i.hints?.length?'（片付いたかも・要確認）':''}`),...(items.length>NEXT_PER_PROJECT?[`  - ほか${items.length-NEXT_PER_PROJECT}件はNOWで確認`]:[])]});
  }catch{nextUnread.push(project.title);nextUnreadIds.push(project.id);nextProblems.push(`- [NOW項目の記録が不正です](90_system/now-items/${project.id}.json)`);}
 }
 // プロジェクトを決めずに本人が追加した行動と、どのプロジェクトにも結び付いていないメモから出たタスクの分類とAIの提案。アプリが読む一覧も同時に書く（内容が変わったときだけ）。
 const unassignedFront=new Set<string>(),unassignedBuilt=await unassigned();
 // プロジェクト未定の行動に本人が付けた期日も、プロジェクトの項目と一緒に期日順で前に出し、見直す日が先の行動はたたむ。
 for(const i of unassignedBuilt.items.items){
  if(!i.action||i.resolution!==null||i.someday)continue;
  const dates=i.schedule?scheduleLabel({due:i.schedule.due,review_after:i.schedule.review_after,repeat:repeatOfListed(i.schedule),firmness:i.schedule.firmness??null}):'';
  if(i.promise)promised.push({since:i.promise.since,due:i.schedule?.due??null,id:UNASSIGNED_SCOPE,place:UNASSIGNED_TITLE,text:`次の一手: ${clip(i.label+i.text)}`,promise:i.promise,dates:[dates,i.effort?effortLabel(i.effort):''].filter(Boolean).join('・')});
  const handed=!!i.delegation;
  if(i.delegation)delegated.push({since:i.delegation.since,id:UNASSIGNED_SCOPE,place:UNASSIGNED_TITLE,text:`次の一手: ${clip(i.label+i.text)}`,delegation:i.delegation,...(i.worked?{worked:i.worked.on}:{}),...(i.question?{question:i.question}:{}),dates:[dates,i.steps?clip(stepsLabel(i.steps),80):''].filter(Boolean).join('・')});
  if(i.progress&&!i.waiting&&!handed)progressing.push({updated:i.progress.updated,id:UNASSIGNED_SCOPE,place:UNASSIGNED_TITLE,text:`次の一手: ${clip(i.label+i.text)}`,progress:{...i.progress,...(progressTouched(i)?{worked:progressTouched(i)!}:{})},dates:[i.schedule?scheduleLabel({due:i.schedule.due,review_after:i.schedule.review_after,repeat:repeatOfListed(i.schedule),firmness:i.schedule.firmness??null}):'',i.effort?effortLabel(i.effort):'',i.steps?clip(stepsLabel(i.steps),80):''].filter(Boolean).join('・')});
  if(i.waiting&&!handed&&!i.promise)waiting.push({since:i.waiting.since,id:UNASSIGNED_SCOPE,key:i.key,place:UNASSIGNED_TITLE,text:`次の一手: ${clip(i.label+i.text)}`,...(i.waiting.who?{who:i.waiting.who}:{}),dates:i.schedule?scheduleLabel({due:i.schedule.due,review_after:i.schedule.review_after,repeat:repeatOfListed(i.schedule),firmness:i.schedule.firmness??null}):'',check:i.schedule?.review_after!=null&&i.schedule.review_after<=today});
  if(!i.schedule)continue;
  const schedule={due:i.schedule.due,review_after:i.schedule.review_after},repeat=repeatOfListed(i.schedule),firmness=i.schedule.firmness??null;
  if(schedule.due&&!i.waiting)loadEntries.push({scope:UNASSIGNED_SCOPE,key:i.key,section:i.section,text:clip(i.label+i.text),due:schedule.due,repeat,effort:i.effort,firm:firmness==='firm'});
  calendarItems.push({projectId:UNASSIGNED_SCOPE,projectTitle:UNASSIGNED_TITLE,itemKey:i.key,section:i.section,text:i.label+i.text,due:schedule.due,reviewAfter:schedule.review_after,firmness,scheduledAt:schedules.records.find(r=>r.id===i.schedule!.id)?.created_at??clock.toISOString()});
  if(i.waiting||i.progress||handed)continue;
  const {bucket,hidden}=scheduleBucket(schedule,today);
  if(hidden)resting++;
  else if(awaitingRound({due:schedule.due,repeat},today))routines.push(schedule.due!);
  else if(bucket==='overdue'||bucket==='today'||bucket==='week'){unassignedFront.add(i.key);dated.push({bucket:duePlacement(bucket,firmness),due:schedule.due!,id:UNASSIGNED_SCOPE,row:`- 期日 ${schedule.due}${dueNotes({repeat,firmness})} — ${UNASSIGNED_TITLE} 次の一手: ${clip(i.label+i.text)}${schedule.review_after?`（見直す日 ${schedule.review_after}）`:''}${i.effort?`（${effortLabel(i.effort)}）`:''}${i.steps?`（${clip(stepsLabel(i.steps),80)}）`:''}`});}
 }
 const load=dueLoad(loadEntries,today,dueLoadSettings(config));
 // 頼んだ相手の名前（登録した人は登録した名前、読めない・外した人はID）。頼まれたことがあるときだけ人の定義を読む。
 const personNames=new Map<string,string>();
 if(promised.some(p=>p.promise.person!==undefined))try{for(const p of (await inspectPeople(vault)).people)personNames.set(p.id,p.name);}catch{/* 読めない定義はHOMEとdoctorで示す。 */}
 // 連絡待ちの「返事が来たかも」（item-wait-replies.ts）。HOMEと今日の見通しが計算して入れる（入れなければ出さない）。
 const replies:WaitReply[]=[];
 return{replies,today,load,schedules,listed,areaMode,areaVocabulary,nextGroups,nextProblems,nextUnread,nextUnreadIds,dated,orphaned,resting,routines,waiting,progressing,delegated,pausedQuestions,promised,personNames,ready,blocked,calendarItems,somedayOrphans,unassignedFront,unassigned:unassignedBuilt};
}
