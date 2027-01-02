import { projectIssueFields,inspectProjects,readProjects } from './projects.js';
import { rebuildPoliciesLocked } from './policies.js';
import { readGitDraftRecords,readGitCollectProblems } from './git-drafts.js';
import { dayNoteSection,readDayCloses } from './day-closes.js';
import { rebuildSomedayLocked,somedaySection } from './someday.js';
import { rebuildWeeklyReviewLocked,weeklyReviewHomeLine } from './weekly-review.js';
import { rebuildItemFlowLocked } from './item-flow.js';
import { Vault,parseMarkdown } from './storage.js';
import { buildReviewIndex,writeReviewIndexLocked } from './candidate-review.js';
import { readEffectiveInputs } from './effective-inputs.js';
import { readReceipts,generatedMarkdown,rebuildNowLocked,writeGeneratedLocked } from './views.js';
import { readInputs } from './capture.js';
import { applyDayStart,readNowDayStarts } from './day-start.js';
import { nowItemsPath } from './item-resolutions.js';
import { readIntakeReceipts,writeIntakeFeaturesLocked } from './intake.js';
import { unassignedReferenceSection, unreadInputs } from './references.js';
import { effectiveReferenceMarks } from './reference-marks.js';
import type { HubConfig } from './types.js';
import { writePrivacyPatternsLocked } from './secrets.js';
import { rebuildIdeaIndexLocked,ideaSection } from './idea-links.js';
import { rebuildUnassignedActionsLocked,unassignedActionsSection } from './unassigned-actions.js';
import { insightsNotices,insightsSection,rebuildInsightsLocked } from './insights.js';
import { inspectPeople,peopleIndexPath } from './people.js';
import { writeCalendarLocked } from './calendar.js';
import { plain } from './dashboard/shared.js';
import { todaySection } from './dashboard/today-section.js';
import { secretInputRows } from './dashboard/secrets-section.js';
import { candidateSections } from './dashboard/review-section.js';
import { collectNextItems } from './dashboard/next-items.js';
import { blockedSection,nextSection,projectSections,promisedSection,waitingSection } from './dashboard/next-section.js';
import { receiptStatus } from './dashboard/status-section.js';
import { revisitSection } from './dashboard/revisit-section.js';
import { concernSection } from './dashboard/concern-section.js';
import { decisionCheckSection } from './dashboard/decision-check-section.js';
import { resumeSection } from './dashboard/resume-section.js';
import { goalSection } from './dashboard/goal-section.js';
import { keywordHintSection } from './dashboard/keyword-hint-section.js';
import { rebuildWaitRepliesLocked } from './item-wait-replies.js';
import { rebuildDecisionsLocked } from './decisions.js';
import { rebuildMixedMemosLocked } from './memo-split-actions.js';
import { periodHomeLine,rebuildPeriodsLocked } from './period-review.js';
import { rebuildRecordLinksLocked } from './record-links.js';
import { rebuildScreenStateLocked,screenStatePath } from './screen-state.js';
import { lookingBackSection } from './dashboard/looking-back-section.js';
import { backupSection,policyReviewSection,recordProblems,rereadProblems } from './dashboard/problems.js';
export { daysSince } from './dashboard/shared.js';
export { secretInputRows } from './dashboard/secrets-section.js';

/**
 * NOWと項目一覧に書いた日付が、今と違う1日の区切りで数えたもの（区切りを知らない前の版が書いたものも）なら、作り直して数え直す。
 * 数えた区切りはプロジェクトごとに残すので、できなかった分は次のHOMEの作り直しで数え直す。できなくてもHOMEは作り、「失敗と競合」に示す。
 */
async function recountNowsLocked(config:HubConfig,vault:Vault):Promise<string[]>{
 if((await inspectProjects(config)).issues.length)return[];
 const counted=await readNowDayStarts(vault),stale:string[]=[],problems:string[]=[];
 for(const p of await readProjects(config)){
  if(p.merged_into)continue;
  // 項目一覧がない・読めないプロジェクトは数え直さない（読めないことは項目の欄で示す）。
  let generatedAt:unknown;
  try{generatedAt=JSON.parse(await vault.read(nowItemsPath(p.id))??'null')?.generated_at;}catch{continue;}
  if(typeof generatedAt!=='string')continue;
  const last=counted[p.id];
  if(!last||last.generated_at!==generatedAt||last.hour!==config.dayStartHour)stale.push(p.id);
 }
 if(!stale.length)return problems;
 try{
  const inputs=await readInputs(config),receipts=await readReceipts(config);
  for(const id of stale)await rebuildNowLocked(vault,config,id,inputs,receipts);
 }catch(error){problems.push(`- NOWの日付を、今の1日の区切り（${config.dayStartHour}時）で数え直せませんでした: ${plain(error instanceof Error?error.message:String(error))}（次にHOMEを作り直すときに、もう一度数え直します）`);}
 return problems;
}
export async function rebuildDashboard(config:HubConfig,options:{now?:Date}={}):Promise<{path:string;conflict?:string}>{
 const vault=new Vault(config);return vault.withLock(()=>rebuildDashboardLocked(config,vault,options));
}
/** Writerロックを持つ呼び出し元から使う。競合の片付けで、HOMEを作り直すときにも使う。 */
export async function rebuildDashboardLocked(config:HubConfig,vault:Vault,options:{now?:Date}={}):Promise<{path:string;conflict?:string}>{
 const clock=options.now??new Date();
 // アプリが「選んで深掘り」で同じ追加規則を当てられるよう、設定の伏せ字の規則を同期するファイルへ書く（内容が変わったときだけ）。
 await writePrivacyPatternsLocked(config,vault);
 // 長い処理の間に別の受付が1日の区切りを変えていることがあるため、ここで読み直す。
 await applyDayStart(config);
 const dayStartProblems=await recountNowsLocked(config,vault);
 // 端末が、この本体の受け付ける依頼と欄を知るための一覧（内容が変わったときだけ書く）。
 await writeIntakeFeaturesLocked(config,vault);
 {
  // 不正なプロジェクト定義があると一覧・方針・候補を組み立てられない。どのファイルのどの項目かをHOMEに示して止める。
  const definitionIssues=(await inspectProjects(config)).issues;
  if(definitionIssues.length){
   const text=`# ContextHub\n\n生成時点: ${clock.toISOString()}\n\n## プロジェクト定義の不正（${definitionIssues.length}件）\n次のプロジェクト定義を読めないため、整理・HOMEの一覧・方針の更新を止めています。端末からのメモは受け付けて記録し、失われません（プロジェクトへの関連付けは定義を直すまで待ちます）。括弧内の項目を直してから、次のcycleを待つか \`ctx doctor\` で確認してください。\n${definitionIssues.map(i=>`- [${plain(i.path)}](<${i.path}>): ${plain(projectIssueFields(i))}`).join('\n')}\n\n名前（title）は1〜200文字、別名（aliases）とキーワード（keywords）は1件100文字までの文字列を50件まで、状態（status）は文字列で書きます。\n`;
   return writeGeneratedLocked(vault,'HOME.md',generatedMarkdown({schema_version:1,generated_by:{model:'deterministic-writer',prompt_version:1},generated_at:clock.toISOString(),verified:false},text));
  }
  const modifiedKnowledge=await rebuildPoliciesLocked(config,vault);
  const projects=await readProjects(config),review=await buildReviewIndex(config,{now:clock}),effective=await readEffectiveInputs(config),receipts=await readReceipts(config),acks=await readIntakeReceipts(config);
  await writeReviewIndexLocked(vault,review);
  const {pending,attention,history,reviewRows}=candidateSections(review.items,projects);
  // 進行中のプロジェクトの項目と、プロジェクト未定の行動（アプリが読む一覧も同時に書く。内容が変わったときだけ）を読み、欄ごとに振り分ける。
  const next=await collectNextItems(config,vault,{clock,projects,effective,unassigned:()=>rebuildUnassignedActionsLocked(config,vault,effective,clock)});
  // 連絡待ちの「返事が来たかも」（アプリが読む一覧も書く）。プロジェクト未定の一覧を作り直した後に読む。作れなくてもHOMEは作り、「失敗と競合」に示す。
  const replyProblems:string[]=[];
  try{const built=await rebuildWaitRepliesLocked(config,vault,clock,{projects,effective});next.replies.push(...built.replies.replies);for(const path of built.problems)replyProblems.push(`- 「返事が来たかも」の「違う」の記録を読めません: ${plain(path)}（そのメモが候補に出ることがあります。\`ctx doctor\`で確認してください）`);}
  catch(error){replyProblems.push(`- 「返事が来たかも」を作れませんでした: ${plain(error instanceof Error?error.message:String(error))}`);}
  const {today,schedules,nextUnread,nextProblems,calendarItems,somedayOrphans,unassignedFront}=next;
  const nextText=nextSection(next),projectText=projectSections(config,next);
  // 本人が設定したリポジトリのコミットから作った下書きのうち、未確認のもの。
  const draftRecords=await readGitDraftRecords(config),drafts=draftRecords.drafts.filter(d=>d.status==='pending'),gitProblems=await readGitCollectProblems(vault);
  const draftSection=drafts.length?`\n\n## 作業記録の下書き（${drafts.length}件）\nコミット履歴から作った下書きです。アプリで本文を確認・編集して入力にするか、見送ってください。CLIでは\`ctx git use\`／\`ctx git dismiss\`を使います。\n${drafts.map(d=>`- ${plain(projects.find(p=>p.id===d.project_id)?.title??d.project_id)} / ${plain(d.repo)}: コミット${d.commits.length}件 — [${d.id}](${d.path}) / hash ${d.hash}`).join('\n')}`:'';
  const reviewRaw=await vault.read('REVIEW.md');let reviewDays=config.retrieve.digestDays;
  if(reviewRaw!==undefined)try{const d=parseMarkdown(reviewRaw).meta.period_days;if(typeof d==='number'&&Number.isSafeInteger(d)&&d>0)reviewDays=d;}catch{/* 解析できないふりかえりは設定の日数で案内する。 */}
  const reviewLink=reviewRaw!==undefined?`\n直近${reviewDays}日のふりかえり: [REVIEW.md](REVIEW.md)`:'';
  // 週次レビューの点検の一覧（アプリが読む派生物）と、最後に見直してからの日数。一覧を作れなくてもHOMEは作り、記録の不正は「失敗と競合」に示す。
  // 増えた・片付けたの週ごとの推移（アプリが読む派生物）。今週の残りをここで積む。作れなくてもHOMEは作る。
  try{await rebuildItemFlowLocked(config,vault,clock,{projects});}catch{/* 記録の不正は「失敗と競合」とdoctorで示す。 */}
  let weeklyLine='';
  try{weeklyLine=`\n${weeklyReviewHomeLine(await rebuildWeeklyReviewLocked(config,vault,clock,{projects,effective}),today,reviewRaw!==undefined)}`;}catch{weeklyLine='\n週次レビューの点検の一覧を作れませんでした（`ctx doctor`で確認してください）。';}
  // 人ごとの見返し。人を登録しているときだけ一覧へのリンクを出す。
  const people=await inspectPeople(vault),peopleLink=people.people.length&&await vault.read(peopleIndexPath)!==undefined?`\n人ごとの見返し（${people.people.length}人）: [PEOPLE.md](${peopleIndexPath})`:'';
  const {statuses,statusSummary,usageNote}=await receiptStatus(config,vault,{clock,acks,receipts,effective});
  // 期日の欄に載せた（またはたたんだ）行動は、プロジェクト未定の欄では件数だけを示す。
  const unassignedActions=unassignedActionsSection(config,next.unassigned,new Map(effective.map(u=>[u.chain.root.id,u.chain.root.path])),nextText?unassignedFront:new Set(),true);
  // 1日の締めで残した明日へのひとこと。次に締めるか本人が消すまで、HOMEの先頭に置く。記録を読めなくてもHOMEは作り、「失敗と競合」に示す。
  let dayNote='';
  try{dayNote=dayNoteSection((await readDayCloses(vault)).records,today);}catch{/* 上のとおり。 */}
  // 週次の統合の結果（今週の気づき）。設定で有効にしたときだけ出す。記録を読めなくてもHOMEは作り、「失敗と競合」に示す。
  let insightsText='',insightsLines:string[]=[];
  try{const built=await rebuildInsightsLocked(config,vault,effective,clock);insightsText=insightsSection(config,built.insights,clock);insightsLines=insightsNotices(config,built,clock);}
  catch{if(config.synthesis.enabled)insightsLines=['- 週次の統合の記録を読めません（`ctx doctor`で確認してください）'];}
  // 今週の気づきと、行動につながる欄（次の一手）を、プロジェクトの一覧より前に置く。
  // 「いつかやる」の一覧（アプリが読む派生物）と欄。移した項目・休止中のプロジェクト・置いたアイデアを、最後に見直した日の古い順に並べる。
  let somedayText='',resumeText='';
  try{const list=await rebuildSomedayLocked(config,vault,clock,projects);somedayText=somedaySection(list,today);resumeText=await resumeSection(vault,list,{today,projects});}catch{/* 一覧を作れなくてもHOMEは作る。記録の不正は「失敗と競合」に示す。 */}
  if(somedayOrphans.length)somedayText=`${somedayText||'## いつかやる'}\n\n「いつかやる」から外れた項目（本文が変わったかNOWから外れたため、移したままにできませんでした。${somedayOrphans.length}件。新しい項目をアプリの「…」から移し直し、この記録は\`ctx item someday <project> <key> --clear --confirm\`で外してください）:\n${somedayOrphans.join('\n')}`;
  // 本人が「また読む日」を付けた記録のうち、その日が来たもの。記録の不正は「失敗と競合」に示す（errorsはこの後で作るので、ここでは一時的に集める。懸念も同じ）。
  const sectionProblems:string[]=[...dayStartProblems,...replyProblems],revisitText=await revisitSection(config,vault,sectionProblems,{clock});
  // 本人が置いた懸念のうち、見直す日が来たもの。記録の不正は「失敗と競合」に示す。
  const concernText=await concernSection(config,vault,sectionProblems,{clock,projects});
  // 解決にしたときに本人が付けた答え合わせの日が来たもの。記録の不正は「失敗と競合」に示す。
  const decisionCheckText=await decisionCheckSection(config,vault,sectionProblems,{clock,projects});
  // 本人が置いた期間のある目標と、結んだプロジェクトの動き。記録の不正は「失敗と競合」に示す。
  const goalText=await goalSection(config,vault,sectionProblems,{clock,projects});
  // 前の今ごろ（1か月前・3か月前・半年前・1年前の同じ日に書いた記録）。読めなくてもHOMEは作る。
  let lookingBackText='';
  try{lookingBackText=await lookingBackSection(config,{clock,effective,projects});}catch(error){sectionProblems.push(`- 前の今ごろを作れませんでした: ${plain(error instanceof Error?error.message:String(error))}`);}
  // プロジェクトのキーワードの候補（アプリが読む派生物も書く）。プロジェクトの一覧の後に置く。記録の不正は「失敗と競合」に示す。
  const keywordText=await keywordHintSection(config,vault,sectionProblems,{clock,projects,effective});
  // メモの [[ ]] リンクの一覧（アプリが読む派生物。内容が変わったときだけ書く）。作れなくてもHOMEは作り、「失敗と競合」に示す。
  try{await rebuildRecordLinksLocked(config,vault,{effective,projects});}catch(error){sectionProblems.push(`- メモの [[ ]] リンクの一覧を作れませんでした: ${plain(error instanceof Error?error.message:String(error))}`);}
  // 決めたことの一覧（アプリが読む）。HOMEには並べず、作れなかったときと読めない記録だけを「失敗と競合」に示す。
  try{for(const path of (await rebuildDecisionsLocked(config,vault,clock,{projects})).problems)sectionProblems.push(`- 決めたことの一覧への操作の記録を読めません: ${plain(path)}（その操作は一覧に反映していません。\`ctx doctor\`で確認してください）`);}
  catch(error){sectionProblems.push(`- 決めたことの一覧を作れませんでした: ${plain(error instanceof Error?error.message:String(error))}`);}
  // 複数の話が混ざっているかもしれないメモ（アプリが読む派生物）。HOMEには並べない（週次レビューの最初の段に出す）。
  try{await rebuildMixedMemosLocked(config,vault,effective);}catch(error){sectionProblems.push(`- 混ざっているかもしれないメモの一覧を作れませんでした: ${plain(error instanceof Error?error.message:String(error))}`);}
  // 月と年のふりかえり（月ごとのまとめはアプリが読む）。HOMEには、月替わりと年末年始だけ入口を1行出す。元の記録の不正は、それぞれの記録の欄で示す。
  let periodLine='';
  try{const line=periodHomeLine((await rebuildPeriodsLocked(config,vault,clock,{projects,effective})).months,today);if(line)periodLine=`\n${line}`;}
  catch(error){sectionProblems.push(`- 月と年のふりかえりを作れませんでした: ${plain(error instanceof Error?error.message:String(error))}`);}
  const selected=await todaySection(vault,sectionProblems,{today,projects,effective});
  const lead=[dayNote,selected,insightsText,goalText,nextText,revisitText,concernText,decisionCheckText,resumeText,unassignedActions,promisedSection(next),waitingSection(next),blockedSection(next),somedayText,lookingBackText].filter(Boolean).map(x=>x+'\n\n').join('');
  // 秘密情報らしい文字列を含むメモ。原文は変えずモデルへ渡す前に伏せているが、同期先の端末には原文のまま残る。
  const secretRows=secretInputRows(config,effective.flatMap(u=>[u.chain.root,...u.chain.revisions]));
  // 似ているアイデアの索引。束ねの記録が壊れていてもHOMEは作り、壊れた記録を示す。
  let ideaText='',ideaProblem:string|undefined;
  try{ideaText=ideaSection(await rebuildIdeaIndexLocked(config,vault,clock));}catch(error){ideaProblem=error instanceof Error?error.message:String(error);}
  const errors:string[]=[];
  if(ideaProblem)errors.push(`- ${plain(ideaProblem)}（似ているアイデアの一覧を更新できません。\`ctx doctor\`で確認してください）`);
  errors.push(...sectionProblems);
  const referenceMarks=await recordProblems(config,vault,errors,{clock,acks,modifiedKnowledge,projects,draftRecords,nextProblems,insightsLines,schedules,people});
  // 期日のカレンダー用ファイル。書けなくてもHOMEは作り、「失敗と競合」に示す。
  // NOW項目を読めないプロジェクトがある間は、予定が一時的に消えないよう前回のファイルを残す。
  if(!config.calendar?.enabled||!nextUnread.length)try{await writeCalendarLocked(config,vault,calendarItems);}catch{errors.push('- 期日のカレンダー用ファイル（90_system/calendar/contexthub.ics）を書き出せませんでした（`ctx doctor`で確認してください）');}
  // 採用から（または前回「まだ有効」と確かめてから）日数が過ぎた方針。古い順に数件だけ出し、止めるかどうかは本人が決める。
  const policyText=await policyReviewSection(config,vault,errors,{clock,effective,projects});
  // バックアップから復元できるかの確認結果。バックアップ先を設定していないか、確認したことがない間は何も出さない。
  const backupLine=await backupSection(config,vault,errors,clock);
  // 本人が誤りとして外した項目のメモの読み直しに失敗したもの。外した項目は外れたままで、読み直しだけを再試行できる。
  await rereadProblems(config,vault,errors,effective);
  // アプリの「今日」と「確認」に並べるもの（アプリが読む派生物）。ほかの一覧を作り直した後に計算する。作れなくてもHOMEは作り、「失敗と競合」に示す（古い一覧を正しいものとして見せないよう、ファイルは消す）。
  try{await rebuildScreenStateLocked(config,vault,clock,{projects,effective,review:review.items,...(draftRecords.problems.length?{}:{drafts:draftRecords.drafts})});}catch(error){await vault.remove(screenStatePath).catch(()=>{/* 残っても、日付が合わなくなれば使われない。 */});errors.push(`- 画面用の状態（90_system/screen-state.json）を作れませんでした: ${plain(error instanceof Error?error.message:String(error))}`);}
  // 比較を開始したVaultだけで再集計する。旧経路は比較用の同期や破損の影響を受けない。
  try{
   if(await vault.exists('90_system/work/current.json')||await vault.exists('90_system/work/head.json')){
    const {refreshWorkLocked}=await import('./work/publication.js');
    await refreshWorkLocked(config,vault,clock);
   }
  }catch{ /* 比較用の読取側では直前の世代と更新中の表示を保つ。 */ }
  for(const p of gitProblems)errors.push(`- 作業記録の下書き（${plain(p.projectId)} / ${plain(p.repo)}）: ${plain(p.error)}`);
  const text=`# ContextHub\n\n生成時点: ${clock.toISOString()}\n同期された時点の表示です。端末保存・Mac mini受領・整理完了はそれぞれ別の状態です。${reviewLink}${weeklyLine}${periodLine}${peopleLink}${backupLine}\n\n${lead}${projectText}${keywordText?`\n\n${keywordText}`:''}${draftSection}\n\n## 確認待ち（${pending.length}件）\n${reviewRows(pending)}\n\n候補を開いて内容・理由・出典を確認し、アプリかctxコマンドで採用・却下してください。保留は閉じるだけです。AI候補は未承認です。${policyText}\n\n## 要確認（${attention.length}件）\n${attention.length?'古くなった候補（元のメモの訂正・同じ名前のプロジェクトなど）と、同期・形式を確かめられない候補です。古くなった候補は採用できません。不要なら却下すると判断履歴へ移ります。\n':''}${reviewRows(attention)}\n\n## 有効方針\n[共通方針](POLICY.md)。各プロジェクトのPOLICY.mdに対象方針を掲載します。参考知識は必要時に検索します。\n\n## 判断履歴\n${reviewRows(history)}${ideaText}${unassignedReferenceSection(config,effective,effectiveReferenceMarks(referenceMarks.records),await unreadInputs(config))}${secretRows}\n\n## 受領と整理状況\n${usageNote}${statusSummary}${statuses.join('\n')||'入力はありません。'}\n\n## 失敗と競合\n${errors.join('\n')||'記録された失敗・競合はありません。'}\n\n正式知識は根拠が訂正されても自動変更しません。根拠の訂正履歴と承認内容を確認してください。\n`;
  return writeGeneratedLocked(vault,'HOME.md',generatedMarkdown({schema_version:1,generated_by:{model:'deterministic-writer',prompt_version:1},generated_at:clock.toISOString(),verified:false},text));
 }
}
