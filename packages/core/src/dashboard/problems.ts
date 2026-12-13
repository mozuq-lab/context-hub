import { modifiedKnowledgeWarning } from '../policy-manifest.js';
import { readGitDraftRecords } from '../git-drafts.js';
import { readItemWaits } from '../item-waits.js';
import { readItemAgendas } from '../item-agendas.js';
import { readItemPromises } from '../item-promises.js';
import { readItemDelegations } from '../item-delegations.js';
import { readItemMilestones } from '../item-milestones.js';
import { readProjectMilestones } from '../project-milestones.js';
import { readItemProgress } from '../item-progress.js';
import { readItemBlocks } from '../item-blocks.js';
import { readDayCloses } from '../day-closes.js';
import { readItemSomedays } from '../item-somedays.js';
import { readSomedayReviews } from '../someday.js';
import { readWeeklyReviews } from '../weekly-review.js';
import { readItemRoundKeeps } from '../item-rounds.js';
import { readItemOccurrences,type readItemSchedules } from '../item-schedules.js';
import { readAskRecords } from '../ask.js';
import { mergeIssues } from '../projects.js';
import { dateLabel } from '../views.js';
import { intakePaths,intakeErrorSchema,intakeErrorMessage,isIntakeRefusal,withdrawnIntake,refusalNoticeVisible,REFUSAL_NOTICE_DAYS,type readIntakeReceipts } from '../intake.js';
import { listConflicts } from '../conflicts.js';
import { historyStopped,historyPath } from '../history.js';
import { referencesStopped,referencesPath } from '../references.js';
import { readReferenceMarks } from '../reference-marks.js';
import { readExclusionOverlays,rereadResolutionIds } from '../item-rereads.js';
import { backupHomeLine,backupStatus,readBackupChecks } from '../backup-check.js';
import { stoppedPeoplePages,type inspectPeople } from '../people.js';
import { POLICY_REVIEW_ROWS,policyReviewDays,policyReviewItems } from '../policy-reviews.js';
import { isDeepStrictEqual } from 'node:util';
import type { EffectiveInput } from '../effective-inputs.js';
import type { Vault } from '../storage.js';
import type { HubConfig, Project } from '../types.js';
import { clip,plain } from './shared.js';

/** HOMEの「失敗と競合」に載せる、受付の失敗・生成物の競合・記録の不正。errorsへ順に足し、資料の記録（資料棚に使う）を返す。 */
export async function recordProblems(config:HubConfig,vault:Vault,errors:string[],{clock,acks,modifiedKnowledge,projects,draftRecords,nextProblems,insightsLines,schedules,people}:{clock:Date;acks:Awaited<ReturnType<typeof readIntakeReceipts>>;modifiedKnowledge:string[];projects:Project[];draftRecords:Awaited<ReturnType<typeof readGitDraftRecords>>;nextProblems:string[];insightsLines:string[];schedules:Awaited<ReturnType<typeof readItemSchedules>>;people:Awaited<ReturnType<typeof inspectPeople>>}){
 // 依頼のファイルがもうない受付失敗（受け付ける前に端末が取り下げた・本人が消した）は、示し続けない（withdrawnIntake）。
 // 理由付きの拒否は依頼への答えなので、ファイルがなくても数日だけ示す。競合は示す。
 const intakeNow=new Set(await intakePaths(vault));
 for(const path of await vault.files('90_system/intake-errors'))if(path.endsWith('.json')){try{const e=intakeErrorSchema.parse(JSON.parse((await vault.read(path))!));if(e.status==='error'&&(acks.some(a=>a.path===e.path)||await withdrawnIntake(vault,e,intakeNow)))continue;
  // 理由付きの拒否は依頼への答え。異常ではないので、拒否から数日だけ示して消す（記録は依頼の結果として残る）。
  if(isIntakeRefusal(e)&&!refusalNoticeVisible(e,clock.getTime()))continue;
  errors.push(`- [${plain(e.path)}](${e.path}): ${e.status==='conflict'?'競合':isIntakeRefusal(e)?`断った依頼（${REFUSAL_NOTICE_DAYS}日間表示）`:'受付失敗'} / ${plain(intakeErrorMessage(e))} / 記録: [詳細](${path})`);}catch{errors.push(`- 受付エラー記録不正: ${plain(path)}`);}}
 // 退避は対象ごとにまとめる。NOWは手で変えた時点から更新が止まっているので、そのことと戻し方を示す。
 for(const g of await listConflicts(config)){
  const count=g.files.length>1?`、退避${g.files.length}件`:'';
  if(g.kind==='now')errors.push(`- [NOWの更新が止まっています](${g.latest}): ${plain(g.title??g.projectId??g.target)} — NOW.mdの自動領域が手で変更されています（${g.stoppedAt?dateLabel(g.stoppedAt,config.timezone)+'の生成から':''}更新なし${count}）。アプリの「生成版に戻す」か\`ctx conflict resolve\`で戻せます。手で変えた行はメモとして残ります`);
  else errors.push(`- [生成物の競合](${g.latest}): ${plain(g.target)}${count?` / ${count.slice(1)}`:''}${g.resolvable?' — `ctx conflict resolve`で作り直せます':''}`);
 }
 if(modifiedKnowledge.length)errors.push(`- ${plain(modifiedKnowledgeWarning(modifiedKnowledge))}`);
 for(const issue of mergeIssues(projects))errors.push(`- ${plain(issue)}（project.mdのmerged_intoを直すか外してください）`);
 for(const path of draftRecords.problems)errors.push(`- [作業記録の下書きの記録が不正です](${path})`);
 errors.push(...nextProblems);
 errors.push(...insightsLines);
 for(const project of projects)if(await historyStopped(vault,project.id))errors.push(`- [経緯の更新が止まっています](${historyPath(project.id)}): ${plain(project.title)} — HISTORY.mdが手で変更されています。経緯は根拠から作り直す派生物なので、ファイルを消すと次のcycleで作り直します`);
 for(const project of projects)if(await referencesStopped(vault,project.id))errors.push(`- [資料の更新が止まっています](${referencesPath(project.id)}): ${plain(project.title)} — REFERENCES.mdが手で変更されています。資料は整理結果から作り直す派生物なので、ファイルを消すと次のcycleで作り直します`);
 for(const path of schedules.problems)errors.push(`- [期日・見直す日の記録が不正です](${path})`);
 for(const path of (await readItemWaits(vault)).problems)errors.push(`- [連絡待ちの記録が不正です](${path})`);
 for(const path of (await readItemAgendas(vault)).problems)errors.push(`- [次に話すことの記録が不正です](${path})`);
 for(const path of (await readItemPromises(vault)).problems)errors.push(`- [頼まれたことの記録が不正です](${path})`);
 for(const path of (await readItemDelegations(vault)).problems)errors.push(`- [AIに任せるの記録が不正です](${path})`);
 for(const path of (await readProjectMilestones(vault)).problems)errors.push(`- [節目の記録が不正です](${path})`);
 for(const path of (await readItemMilestones(vault)).problems)errors.push(`- [節目の振り分けの記録が不正です](${path})`);
 for(const path of (await readItemBlocks(vault)).problems)errors.push(`- [先に済ませることの記録が不正です](${path})`);
 for(const path of (await readItemProgress(vault)).problems)errors.push(`- [取りかかり中の記録が不正です](${path})`);
 for(const path of (await readDayCloses(vault)).problems)errors.push(`- [1日の締めの記録が不正です](${path})`);
 for(const path of [...(await readItemSomedays(vault)).problems,...(await readSomedayReviews(vault)).problems])errors.push(`- [「いつかやる」の記録が不正です](${path})`);
 // 資料を加える・外す記録の不正。不正な記録は無いものとして資料棚を作る。
 const referenceMarks=await readReferenceMarks(vault);
 for(const path of referenceMarks.problems)errors.push(`- [資料の記録が不正です](${path}) — この記録は無いものとして資料棚を作っています`);
 for(const path of (await readWeeklyReviews(vault)).problems)errors.push(`- [週次レビューの記録が不正です](${path})`);
 for(const issue of people.issues)errors.push(`- [人の定義を確かめてください](${issue.path}): ${plain(issue.message)}`);
 for(const path of await stoppedPeoplePages(vault))errors.push(`- [人ごとの見返しの更新が止まっています](${path}) — 手で変更されています。記録から作り直す派生物なので、ファイルを消すと次のcycleで作り直します`);
 for(const path of (await readItemOccurrences(vault)).problems)errors.push(`- [定例の回の記録が不正です](${path})`);
 for(const path of (await readItemRoundKeeps(vault)).problems)errors.push(`- [定例の「そのまま」の記録が不正です](${path})`);
 for(const path of (await readAskRecords(vault)).problems)errors.push(`- [記録に聞くの問いと答えの記録が不正です](${path})`);
 return referenceMarks;
}
/** HOMEの「見直す方針」の欄。記録の不正はerrorsへ足す。 */
export async function policyReviewSection(config:HubConfig,vault:Vault,errors:string[],{clock,effective,projects}:{clock:Date;effective:EffectiveInput[];projects:Project[]}):Promise<string>{
 let section='';
 try{
  const {items,problems}=await policyReviewItems(config,vault,{now:clock,inputs:effective.map(u=>u.chain.root)}),due=items.filter(i=>i.due);
  for(const path of problems)errors.push(`- [方針の見直しの記録が不正です](${path})`);
  if(due.length){
   const kindLabel={decision:'方針',preference:'好み'} as const,titleOf=(id:string)=>plain(projects.find(p=>p.id===id)?.title??id);
   const rows=due.slice(0,POLICY_REVIEW_ROWS).map(i=>`- [${clip(i.claim,80)}](${i.path}) — ${kindLabel[i.kind]} / ${i.projectId===null?'共通':titleOf(i.projectId)} / 採用 ${dateLabel(i.approvedAt,config.timezone).slice(0,10)}${i.confirmedAt?`・前回確かめた日 ${dateLabel(i.confirmedAt,config.timezone).slice(0,10)}`:''}（${i.days}日前）${i.newInputs?` / その後このプロジェクトを指定したメモ・作業要約 ${i.newInputs}件`:''} / ${i.knowledgeId} / hash ${i.hash}`);
   section=`\n\n## 見直す方針（${due.length}件）\n採用してから（または前回「まだ有効」と確かめてから）${policyReviewDays(config)}日を過ぎた方針です。AIへ渡し続けてよいかを確かめてください。日数が過ぎても方針は止めません。\n${rows.join('\n')}${due.length>POLICY_REVIEW_ROWS?`\n- ほか${due.length-POLICY_REVIEW_ROWS}件（\`ctx policy review\`で確認できます）`:''}\n\n続けるならアプリの採用履歴の「まだ有効」か\`ctx policy keep <ID> --hash <hash> --confirm\`、止めるなら適用停止、書き直すなら置き換える候補を\`ctx propose --supersedes <ID>\`で作ってください。`;
  }
 }catch{errors.push('- 方針の見直しの状態を読めません（`ctx policy review`で確認してください）');}
 return section;
}
/** HOMEの先頭に置く、バックアップから復元できるかの確認結果の1行。警告と記録の不正はerrorsへ足す。 */
export async function backupSection(config:HubConfig,vault:Vault,errors:string[],clock:Date):Promise<string>{
 let backupLine='';
 try{
  const checks=await readBackupChecks(vault),status=backupStatus(config,checks.records,clock);
  backupLine=backupHomeLine(config,status,clock);
  for(const w of status.warnings)errors.push(`- バックアップ: ${w}`);
  for(const path of checks.problems)errors.push(`- [バックアップの確認結果の記録が不正です](${path})`);
 }catch{errors.push('- バックアップの確認結果を読めません');}
 return backupLine;
}
/** 誤りとして外した項目のメモの読み直しに失敗したものを、errorsへ足す。 */
export async function rereadProblems(config:HubConfig,vault:Vault,errors:string[],effective:EffectiveInput[]):Promise<void>{
 // 本人が誤りとして外した項目のメモの読み直しに失敗したもの。外した項目は外れたままで、読み直しだけを再試行できる。
 try{
  const overlays=await readExclusionOverlays(vault);
  for(const unit of effective){const r=overlays.rereads.get(unit.chain.root.id);if(r?.status==='failed'&&unit.receipt&&r.receipt_organized_at===unit.receipt.organized_at&&isDeepStrictEqual(r.resolution_ids,rereadResolutionIds(overlays,unit.chain.root,unit.receipt.organized_at)))errors.push(`- [誤りとして外した項目のメモを読み直せませんでした](${unit.chain.root.path}): ${unit.chain.root.id} — 外した項目はNOWから外れたままです。${r.attempts<config.organize.maxAttempts?`\`ctx cycle --retry-failed\`で読み直しを再試行します（${r.attempts}回失敗）`:`再試行の上限（${r.attempts}回）に達しました。メモを訂正するか、項目を未解決に戻してから外し直すと、もう一度読み直します`}`);}
  for(const path of overlays.problems)errors.push(`- [読み直しの記録が不正です](${path})`);
 }catch{errors.push('- 完了・解決・誤りとして外した記録を読めません（`ctx doctor`で確認してください）');}
}
