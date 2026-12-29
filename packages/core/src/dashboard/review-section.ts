import type { ReviewCandidate } from '../candidate-review.js';
import type { Project } from '../types.js';
import { plain } from './shared.js';
/** 確認待ち・要確認・判断履歴の欄に並べる候補と、候補の行の作り方。 */
export function candidateSections(candidates:ReviewCandidate[],projects:Project[]){
 const pending=candidates.filter(c=>c.status==='pending'&&!c.duplicateOf&&!c.foldedInto),attention=candidates.filter(c=>c.status==='stale'||c.status==='unavailable'),history=candidates.filter(c=>c.status==='approved'||c.status==='rejected');
 const labels={project:'プロジェクト案',knowledge:'知識',decision:'方針',preference:'好み',unknown:'要確認'};
 const titleOf=(id:string)=>plain(candidates.find(c=>c.id===id)?.title??id);
 // 代表の案には根拠のメモの件数（まとめた案の数＋1）とまとめた案の名前を、まとめて判断された案には代表の案の名前を添える。
 const groupNote=(c:ReviewCandidate)=>c.status==='pending'&&c.duplicates?.length?`（根拠のメモ${c.duplicates.length+1}件。まとめた案: ${c.duplicates.map(titleOf).join('、')}）`:'';
 // 既にあるプロジェクトと似ている確認待ちの案には、そのプロジェクトの名前を添える（採用すると別のプロジェクトになる）。
 // 代表の案の行には、まとめた案に付いた分も合わせて示す（アプリの表示と同じ）。
 const similarNote=(c:ReviewCandidate)=>{
  if(c.status!=='pending')return'';
  const ids=[...new Set([c,...(c.duplicates??[]).map(id=>candidates.find(x=>x.id===id))].flatMap(x=>x?.similarProjects??[]))];
  return ids.length?`（似たプロジェクト: ${ids.map(id=>plain(projects.find(p=>p.id===id)?.title??id)).join('、')}）`:'';
 };
 // ほぼ同じ内容としてまとめた方針の候補は、代表の候補の行に件数と主張を添える（アプリの表示と同じく、一覧には代表だけを並べる）。
 const foldNote=(c:ReviewCandidate)=>c.status==='pending'&&c.folded?.length?`（ほぼ同じ候補${c.folded.length}件をまとめています: ${c.folded.map(f=>titleOf(f.id)).join('、')}）`:'';
 const coveredNote=(c:ReviewCandidate)=>c.coveredBy?`（「${titleOf(c.coveredBy)}」とまとめて判断）`:'';
 const reviewRows=(items:ReviewCandidate[])=>items.map(c=>`- [${plain(c.title)}](${c.path}) — ${labels[c.kind]}${groupNote(c)}${foldNote(c)}${similarNote(c)} / ${c.status==='approved'?(c.reflected?'承認済み・反映済み':'承認済み・反映待ち'):c.status==='rejected'?(c.undoneAt?'却下を取り消し済み':'却下済み'):c.status==='pending'?'未承認':'要確認'}${coveredNote(c)} / ${plain(c.rationale)}${c.adoptedTarget?' / '+(c.adoptedTarget.scope==='global'?'共通':`project:${c.adoptedTarget.projectId}`):''}${c.retired?' / 適用停止'+(c.retiredAt?' '+c.retiredAt:''):''}${c.warnings.length?' / '+plain(c.warnings.join(' ')):''}`).join('\n')||'該当する候補はありません。';
 return{pending,attention,history,reviewRows};
}
