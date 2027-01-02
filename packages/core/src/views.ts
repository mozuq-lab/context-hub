import { recordNowDayStartLocked } from './day-start.js';
import { readItemTitles, titleOf } from './item-titles.js';
import { nowText } from './markdown-text.js';
import { z } from 'zod';
import { ulid } from 'ulid';
import { readInputs } from './capture.js';
import { readProjects, mergedSources, mergeTargets, outcomeSection, resolveProject } from './projects.js';
import { currentDraftSection, readCurrentDrafts, shownCurrentDraft } from './current-drafts.js';
import { effectiveProjectCurrent, projectCurrentRows, readProjectCurrents, type ProjectCurrentRecord } from './project-current.js';
import { notDoingSection } from './project-not-doing.js';
import { organizeResultSchema } from './llm.js';
import { correctionNotice, effectiveFromInputs, groundedResult } from './effective-inputs.js';
import { forProject } from './topic-projects.js';
import { applyAssociations } from './associations.js';
import { readCorrectionChains } from './corrections.js';
import { Vault, hash, markdown, parseMarkdown, readOncePerLock } from './storage.js';
import { activeResolutions, closedMergeWindows, withinMergeWindow, exclusionReasonText, itemKey, nowItemsPath, projectShowsInput, readItemResolutions, readNowItems, type ItemSection, type NowItem, type ItemResolution } from './item-resolutions.js';
import { effectiveSchedules, listedRepeat, readItemOccurrences, readItemSchedules, scheduleLabel, type ItemOccurrence } from './item-schedules.js';
import { attachRounds, readItemRoundKeeps, type ItemRoundKeep } from './item-rounds.js';
import { effectiveEfforts, effortLabel, readItemEfforts } from './item-efforts.js';
import { effectiveSteps, nowStepsLabel, readItemSteps } from './item-steps.js';
import { ITEM_RELATIONS_LISTED, relationNotes, type NowItemRelated } from './item-relations.js';
import { effectiveNotes, readItemNotes } from './item-notes.js';
import { effectiveProgress, progressLabel, readItemProgress } from './item-progress.js';
import { contextsLabel, effectiveContexts, readItemContexts } from './item-contexts.js';
import { effectiveReferences, readItemReferences, referencesLabel } from './item-references.js';
import { effectiveWaits, readItemWaits, waitingLabel } from './item-waits.js';
import { effectiveAgendas, readItemAgendas } from './item-agendas.js';
import { effectivePromises, promiseLabel, readItemPromises } from './item-promises.js';
import { effectiveOptions, optionsLabel, readItemOptions } from './item-options.js';
import { delegationLabel, effectiveDelegations, readItemDelegations } from './item-delegations.js';
import { effectiveQuestions, readItemQuestions } from './item-questions.js';
import { effectiveItemMilestones, readItemMilestones } from './item-milestones.js';
import { latestMilestones, readProjectMilestones } from './project-milestones.js';
import { blockTargetKeys, blockedLabel, effectiveBlocks, readItemBlocks } from './item-blocks.js';
import { effectiveSomedays, readItemSomedays, SOMEDAY_LABEL } from './item-somedays.js';
import { evidenceBound, inputWhen } from './happened.js';
import { dismissalKey, readHintDismissals } from './resolution-hints.js';
import { computeScopeFolds, foldRecordsFor, foldSectionRows, proposalFoldKey, readFoldRecords, type FoldRow } from './item-folds.js';
import { type CandidateSection } from './candidate-decline-fields.js';
import { declinedAgain, declinedEntries, declinedRow, declinedFields, declinedSectionRows, readDeclineIndex, withoutTaken, type DeclinedCandidate } from './candidate-declines.js';
import { appliedReread, readExclusionOverlays } from './item-rereads.js';
import { actionLabel, actionName, actionSection, actionSource, movedActionIds, sourceRef, type ActionSection } from './actions.js';
import { convertedAliases, hiddenBySplit, readMemoSplitState } from './memo-splits.js';
import type { HubConfig, Input, Project, Receipt } from './types.js';
import { todayIn } from './day-rule.js';

const inputIdSchema = z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/);
export const receiptSchema = z.object({
  schema_version: z.literal(1), input_id: inputIdSchema, input_hash: z.string().regex(/^[0-9a-f]{64}$/).optional(), status: z.enum(['organized', 'failed']), attempts: z.number().int().min(1), organized_at: z.string().datetime({ offset: true }),
  root_input_id: inputIdSchema.optional(), evidence_ids: z.array(inputIdSchema).max(33).optional(), evidence_hash:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  project_registry_hash:z.string().regex(/^[a-f0-9]{64}$/).optional(),
  llm: z.object({ provider: z.string(), model: z.string(), prompt_version: z.number().int().min(1) }).strict(), result: organizeResultSchema.nullable(), writes: z.array(z.string()), error: z.string().nullable(),
}).strict().refine((receipt) => receipt.status === 'organized' ? receipt.result !== null && receipt.error === null : receipt.result === null && receipt.error !== null);

export async function readReceipts(config: HubConfig): Promise<Receipt[]> {
  return readOncePerLock(config, 'receipts', ['90_system/receipts'], () => loadReceipts(config));
}
async function loadReceipts(config: HubConfig): Promise<Receipt[]> {
  const vault = new Vault(config); const receipts: Receipt[] = [];
  for (const file of await vault.files('90_system/receipts')) {
    if (!/^90_system\/receipts\/IN-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(file)) continue;
    try {
      const receipt = await readOncePerLock(config, `receipt:${file}`, [file], async () => receiptSchema.parse(JSON.parse((await vault.read(file))!)));
      if (file !== `90_system/receipts/${receipt.input_id}.json`) throw new Error();
      receipts.push(receipt);
    } catch { throw new Error(`処理記録が不正です: ${file}`); }
  }
  return receipts;
}

// NOW以外の生成物は本文とfrontmatterの両方を保護する。
export function generatedMarkdown(meta: Record<string, unknown>, text: string): string {
  const { generated_hash: _unused, ...contentMeta } = meta;
  return markdown({ ...contentMeta, generated_hash: `sha256:${hash(markdown(contentMeta, text))}` }, text);
}
export function isGeneratedIntact(content: string): boolean {
  try {
    const parsed = parseMarkdown(content); const { generated_hash: expected, ...meta } = parsed.meta;
    return expected === `sha256:${hash(markdown(meta, parsed.text))}`;
  } catch { return false; }
}
/**
 * 人が書き換えた生成物の代わりに、新版を退避する。同じ対象の退避が既にあれば最新の1件を書き直し、
 * 再生成のたびに退避が増え続けないようにする（退避は派生物で、正本は入力と処理記録）。
 */
async function stashConflictLocked(vault: Vault, stem: string, content: string): Promise<string> {
  const escaped = stem.replace(/[.*+?^$()|[\]\\{}]/g, '\\$&');
  const pattern = new RegExp('^90_system/conflicts/' + escaped + '\\.[0-9A-HJKMNP-TV-Z]{26}\\.md$');
  const latest = (await vault.files('90_system/conflicts')).filter(p => pattern.test(p)).sort().at(-1);
  if (latest) { await vault.write(latest, content); return latest; }
  const path = `90_system/conflicts/${stem}.${ulid()}.md`;
  if (!await vault.create(path, content)) throw new Error('退避ファイルが競合しました');
  return path;
}
export async function writeGeneratedLocked(vault: Vault, relative: string, content: string, frozen = false): Promise<{ path: string; conflict?: string }> {
  const existing = await vault.read(relative);
  if (existing !== undefined && (frozen || !isGeneratedIntact(existing))) return { path: relative, conflict: await stashConflictLocked(vault, relative.replaceAll('/', '.'), content) };
  await vault.write(relative, content); return { path: relative };
}

export function associatedProjects(input: Input, receipt: Receipt, config: HubConfig): string[] {
  return [...new Set([...(input.project ? [input.project] : []), ...(receipt.result?.project_candidates.filter((candidate) => candidate.confidence >= config.organize.projectThreshold).map((candidate) => candidate.id) ?? [])])];
}
export const autoStart = '<!-- ctx:auto:start -->';
export const autoEnd = '<!-- ctx:auto:end -->';
export function autoRegion(text: string): { before: string; auto: string; after: string } | undefined {
  const start = text.indexOf(autoStart); const end = text.indexOf(autoEnd);
  if (start < 0 || end <= start || text.indexOf(autoStart, start + autoStart.length) >= 0 || text.indexOf(autoEnd, end + autoEnd.length) >= 0) return undefined;
  return { before: text.slice(0, start), auto: text.slice(start + autoStart.length, end), after: text.slice(end + autoEnd.length) };
}
/** NOWの生成行に付く出典（入力IDへのリンクと日時・出典の注記）。 */
export const generatedRowPattern = /\[IN-[0-9A-HJKMNP-TV-Z]{26}\]\(\.\.\/\.\.\/00_inbox\/[^)]*\)\s*\[[^\]]*出典:/;
/** 作り直しても保つ手動領域の初期の文。 */
export const manualPlaceholder = '（手動領域: この領域は再生成しても保持されます）';
/**
 * 目印が欠けた・重なったNOWを「生成版に戻す」ときに残す手動領域。どこまでが自動領域かを決められないため、
 * 生成版（最後に書いたものと今回のもの）にない行を手で書いた行として残す。出典付きの生成行と目印は残さない。
 * 目印が片方だけ残っていれば、その外側は元のまま保つ。
 */
export function salvageManualRegions(text: string, generated: readonly string[]): { before: string; after: string } {
  const known = new Set(generated.flatMap(g => g.split(/\r?\n/)).map(l => l.trim()));
  const keep = (part: string) => part.replaceAll(autoStart, '').replaceAll(autoEnd, '').split(/\r?\n/)
    .filter(l => !l.trim() || (!known.has(l.trim()) && !generatedRowPattern.test(l))).map(l => l.trim() ? l : '').join('\n').replace(/\n{3,}/g, '\n\n').replace(/^\n+|\n+$/g, '');
  const count = (mark: string) => text.split(mark).length - 1, starts = count(autoStart), ends = count(autoEnd);
  if (starts === 1 && ends === 0) { const at = text.indexOf(autoStart), rest = keep(text.slice(at + autoStart.length)); return { before: text.slice(0, at), after: rest ? `\n\n${rest}\n` : '\n' }; }
  if (starts === 0 && ends === 1) { const at = text.indexOf(autoEnd); return { before: `${keep(text.slice(0, at)) || manualPlaceholder}\n\n`, after: text.slice(at + autoEnd.length) }; }
  return { before: `${keep(text) || manualPlaceholder}\n\n`, after: '\n' };
}
const plain = nowText;
export function dateLabel(iso: string, timezone: string): string { return new Intl.DateTimeFormat('sv-SE', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso)); }

/** 最後に書いたNOWの自動領域。手で変えた行を求める基準。 */
export const nowBaselinePath = (projectId: string) => `90_system/now-generated/${projectId}.json`;
/**
 * NOWを根拠から作り直す。overwriteAutoは本人が「生成版に戻す」を確認した場合だけ使い、
 * 手で書き換えた自動領域を上書きする（自動領域の外の手動領域は保持する）。
 */
/** 入力と処理記録から、訂正・再関連付け・本人の「誤りとして外す」記録を反映した有効な解釈を組み立てる。 */
async function effectiveUnits(config: HubConfig, inputs: Input[], receipts: Receipt[], projects?: Project[]) {
  const chains=await readCorrectionChains(config), hashes=new Map(chains.map(c=>[c.root.id,c.evidenceHash]));
  // 話ごとに分けている元のメモと、分けるのをやめたメモは載せない（分けたメモ・元のメモの方が引き継ぐ。readEffectiveInputsと同じ）。
  const splits=await readMemoSplitState(new Vault(config));
  return applyAssociations(config,effectiveFromInputs(inputs,receipts).filter(e=>!hiddenBySplit(splits,e.chain.root)).map(e=>({...e,chain:{...e.chain,evidenceHash:hashes.get(e.chain.root.id)??''}})),projects);
}
/**
 * ある入力（まとめて指すときは配列）に関わるNOWをまとめて作り直す。誤りとして外す・それを戻す操作では、帰属の取り消しや読み直しの結果が
 * 効いたり外れたりして、操作したプロジェクト以外のNOWも変わるため。今その入力を載せているNOWと、今の帰属先を対象にする。
 */
export async function rebuildNowsForInputLocked(vault: Vault, config: HubConfig, projectIds: string[], inputId: string | readonly string[], alsoProject: string | readonly string[] | undefined, inputs: Input[], receipts: Receipt[]): Promise<void> {
  const targets = new Set(alsoProject === undefined ? [] : typeof alsoProject === 'string' ? [alsoProject] : alsoProject), ids = new Set<string>(typeof inputId === 'string' ? [inputId] : inputId);
  for (const id of projectIds) if (await projectShowsInput(vault, id, ids)) targets.add(id);
  for (const unit of await effectiveUnits(config, inputs, receipts)) if (ids.has(unit.chain.root.id) && unit.receipt) for (const id of associatedProjects(unit.chain.root, unit.receipt, config)) targets.add(id);
  const generatedAt = new Date().toISOString();
  for (const id of projectIds) if (targets.has(id)) await rebuildNowLocked(vault, config, id, inputs, receipts, generatedAt);
}
export async function rebuildNowLocked(vault: Vault, config: HubConfig, projectId: string, inputs: Input[], receipts: Receipt[], generatedAt = new Date().toISOString(), options: { overwriteAuto?: boolean } = {}): Promise<{ path: string; conflict?: string }> {
  if (!/^[a-z0-9][a-z0-9-]{1,40}$/.test(projectId)) throw new Error('プロジェクトIDが不正です');
  // 統合元のプロジェクトへの帰属は、applyAssociationsがこのプロジェクト（統合先）のものとして読み替える。
  const projects = await readProjects(config), sources = mergedSources(projects, projectId);
  const units = await effectiveUnits(config, inputs, receipts, projects);
  const evidence = units.flatMap((unit) => {
    const {chain,receipt}=unit, input=chain.root;
    return receipt?.result && associatedProjects(input,receipt,config).includes(projectId) ? [{input,result:forProject(unit,groundedResult(chain,receipt.input_id,receipt.result),projectId),notice:correctionNotice(unit)}] : [];
  }).sort((left, right) => Date.parse(left.input.occurred_at) - Date.parse(right.input.occurred_at) || left.input.id.localeCompare(right.input.id));
  const summaries = evidence.filter(({ input }) => input.kind === 'work-summary'); const latest = summaries.at(-1);
  // 本人が直接追加した行動。モデルで整理しないため処理記録はなく、最新の文面（訂正があれば訂正）を本人の言葉のまま載せる。
  // 統合元のプロジェクトへ追加した行動も、統合先のNOWに載せる。新しい作業要約が届いても外さない。
  // 別のプロジェクト・プロジェクト未定へ移した行動は、移した先の行動が引き継ぐので載せない。
  const moved = movedActionIds(units.map(u => u.chain.root));
  const actions = units.filter(u => u.chain.root.kind === 'action' && u.chain.root.project !== undefined && (u.chain.root.project === projectId || sources.includes(u.chain.root.project)) && !moved.has(u.chain.root.id))
    .sort((left, right) => Date.parse(left.chain.root.occurred_at) - Date.parse(right.chain.root.occurred_at) || left.chain.root.id.localeCompare(right.chain.root.id));
  // 行動にしたAIの読み取り（提案・作業要約の次の一手）は、元の欄に二重に並べない。どのプロジェクトで行動にしても同じ行は本人が引き取ったものとして扱う。
  const converted = new Set<string>(), convertedKeys = new Set<string>();
  // 話ごとに分けたメモでは、元のメモで行動にした行と同じ行も、引き取ったものとして扱う（分けるのをやめたときも同じ）。
  const splits = await readMemoSplitState(vault), scopes = projects.map(p => p.id);
  for (const unit of units) {
    const from = actionSource(unit.chain.root);
    if (!from) continue;
    const alias = convertedAliases(splits, from, scopes, projectId);
    for (const ref of [sourceRef(from.input_id, from.text), ...alias.refs]) converted.add(ref);
    for (const key of [...(from.key ? [from.key] : []), ...alias.keys]) convertedKeys.add(key);
  }
  const notices = new Map([...evidence.map(e => [e.input.id, e.notice] as const), ...actions.map(u => [u.chain.root.id, correctionNotice(u)] as const)]), unitsById = new Map(units.map(u => [u.chain.root.id, u])), occurredAt = new Map(inputs.map(i => [i.id, i.occurred_at]));
  const ref = (input: Input): string => `[${input.id}](../../${input.path}) [${inputWhen(input, iso => `${dateLabel(iso, config.timezone)} ${config.timezone}`)} 出典:${plain(input.source)}${input.tool ? `/${plain(input.tool)}` : ''} ${input.kind === 'action' ? actionName(input) : input.origin === 'ai-self-report' ? 'AI自己申告/ai-self-report・未検証' : '利用者メモ・未検証'}${input.project === projectId ? '' : '・帰属候補'}]${notices.get(input.id) ? ' '+notices.get(input.id)!.replaceAll('](00_inbox/','](../../00_inbox/') : ''}`;
  const row = (text: string, input: Input, label = ''): string => `- ${label}${plain(text)} ${ref(input)}`;
  // 本人が完了・解決と報告した項目は該当欄から外し、「解決済み・完了」へ移す。項目一覧はアプリ・CLIからの報告の照合に使う。
  // AIの読み違いなどの「誤り」として外した項目も欄から外すが、完了・解決とは分けて理由と一緒に示す。
  const resolutionRecords = await readItemResolutions(vault), resolved = activeResolutions(resolutionRecords, projectId), items = new Map<string, NowItem>(), done: string[] = [], excluded: string[] = [];
  // 本人が付けた期日・見直す日は行の末尾に示す（出典より後ろに置き、項目との照合に使う行頭は変えない）。
  // 引き継ぎは項目がそろってから決まるため、行には項目キーの印を付けておき、最後に日付へ置き換える。
  const mark = '\u0000';
  const entry = (section: ItemSection, text: string, input: Input, label = ''): string[] => {
    const key = itemKey(projectId, section, input.id, text), resolution = resolved.get(key);
    if (!items.has(key)) {
      const wrong = resolution?.action === 'exclude' && resolution.reason ? { action: 'exclude' as const, reason: resolution.reason, ...(resolution.note ? { note: resolution.note } : {}), ...(resolution.not_doing_line ? { not_doing_line: resolution.not_doing_line } : {}) } : undefined;
      items.set(key, { key, section, label, text, input_id: input.id, resolution: resolution ? { id: resolution.id, at: resolution.created_at, source: resolution.source, ...wrong } : null, schedule: null });
      if (wrong) excluded.push(`- ${label || (section === 'next' ? '次の一手: ' : '未解決: ')}${plain(text)} ${ref(input)} — 理由: ${exclusionReasonText(wrong.reason, resolution!.not_doing_line)}${wrong.note ? `（${plain(wrong.note)}）` : ''} / 本人報告 ${dateLabel(resolution!.created_at, config.timezone)} ${resolution!.id}`);
      else if (resolution) done.push(`- ${section === 'next' ? '完了' : '解決'}: ${label}${plain(text)} ${ref(input)} — 本人報告 ${dateLabel(resolution.created_at, config.timezone)} ${resolution.id}`);
    }
    return resolution ? [] : [`${row(text, input, label)}${mark}${key}`];
  };
  // 本人が書いた現在地（統合元の記録も含む）を先頭に置く。読めない記録はHOMEとdoctorで示す。
  let written: ProjectCurrentRecord | undefined, writtenRecords: ProjectCurrentRecord[] | undefined;
  try { writtenRecords = (await readProjectCurrents(vault)).records; written = effectiveProjectCurrent(writtenRecords, projects, projectId); } catch { /* 上のとおり。 */ }
  // メモからAIがまとめた下書き。本人が書いた現在地・作業要約の現在地とは別の欄に、もとのメモと一緒に載せる。本人の記録を読めないときは出さない。
  const evidenceIds = new Set(evidence.map(e => e.input.id));
  const draft = writtenRecords && shownCurrentDraft((await readCurrentDrafts(vault)).state, projects, writtenRecords, projectId, units.filter(u => evidenceIds.has(u.chain.root.id)));
  const current = written ? projectCurrentRows(written, config) : [];
  // 問いだけ届いた週報や、別のプロジェクトの実績で現在地を消さない。次の一手の基準は変えない。
  const hasCurrent = (s: typeof summaries[number]) => s.result.extracted.current.some(i => i.status === 'confirmed');
  const report = summaries.findLast(hasCurrent);
  // 本人が書く前の作業要約は経緯に残し、その後の報告だけを出典付きで添える。
  if (report && (!written || Date.parse(report.input.occurred_at) > Date.parse(written.written_at))) {
    for (const item of report.result.extracted.current) {
      if (item.status === 'confirmed') current.push(row(item.text, report.input, written ? 'その後の報告: ' : ''));
    }
  }
  // 本人が追加した行動を先に、作業要約の次の一手を後に並べる。
  // 本人が足した問い（決めたいこと）は、同じく未解決の先頭に並べる。
  const ownRows = (section: ActionSection) => actions.filter(u => actionSection(u.chain.root) === section).flatMap(unit => {
    const root = unit.chain.root, text = unit.chain.latest.text, rows = entry(section, text, root, actionLabel(section)), item = items.get(itemKey(projectId, section, root.id, text));
    const from = actionSource(root);
    if (item) item.action = from ? { from } : {};
    return rows;
  });
  const taken = (input: Input, text: string, section?: ItemSection) => converted.has(sourceRef(input.id, text)) || (section !== undefined && convertedKeys.has(itemKey(projectId, section, input.id, text)));
  const next = [...ownRows('next'), ...(latest?.result.extracted.next.filter((item) => item.status === 'confirmed' && !taken(latest.input, item.text, 'next')).flatMap((item) => entry('next', item.text, latest.input)) ?? [])];
  const proposals: { row: string; input_id: string; text: string }[] = []; const open: string[] = ownRows('open');
  // 本人が「やらない」と断った候補は、提案にも未解決にも並べない（candidate-declines.ts）。片付けた記録のある行は、その記録のとおりに示す。
  // 別のメモから同じ文面で挙がり直した行（again）は、本人が印を付けたか・分けたかが分かってから外す。
  const declines = withoutTaken(await readDeclineIndex(vault), inputs), hidden = new Map<DeclinedCandidate, CandidateSection>(), again = new Map<string, { hit: DeclinedCandidate; section: CandidateSection }>();
  const hide = (hit: DeclinedCandidate, section: CandidateSection) => { if (!hidden.has(hit) || hit.section === section) hidden.set(hit, section); };
  const declined = (section: 'proposal' | 'open', text: string, input: Input, suggestion = false): boolean => {
    const same = declinedRow(declines, input.id, text);
    if (same) { hide(same, section); return true; }
    const hit = declinedAgain(declines, projectId, input, unitsById.get(input.id)?.chain.latest.text ?? input.text, text, suggestion), key = section === 'proposal' ? proposalFoldKey(projectId, input.id, text) : itemKey(projectId, 'open', input.id, text);
    if (hit) again.set(key, { hit, section });
    return false;
  };
  const propose = (text: string, input: Input, label: string, suggestion = false) => { if (!taken(input, text) && !declined('proposal', text, input, suggestion)) proposals.push({ row: row(text, input, label), input_id: input.id, text }); };
  // 「やることに確定」した未解決の行（項目キーで指した行）は載せない。記録は引き取ったときに行動へ写してある。
  // キーのない提案の行から引き取ったときの、同じメモ・同じ文面の未解決は、後でmergeProposalCopiesが外す。
  const openEntry = (text: string, input: Input, label = '') => { const key = itemKey(projectId, 'open', input.id, text); return convertedKeys.has(key) || (!resolved.has(key) && declined('open', text, input)) ? [] : entry('open', text, input, label); };
  for (const item of evidence) {
    const { input, result } = item;
    if (result.category === 'task' && input.kind === 'memo' && (!latest || Date.parse(input.occurred_at) > Date.parse(latest.input.occurred_at))) propose(result.summary, input, '分類候補task・要確認: ');
    if (result.category === 'question') open.push(...openEntry(result.summary, input));
    for (const suggestion of result.next_action_suggestions) propose(suggestion, input, 'AI提案: ', true);
    for (const value of [...result.extracted.current, ...result.extracted.next]) {
      if (value.status === 'proposal') propose(value.text, input, '提案: ');
      if (value.status === 'unverified') open.push(...openEntry(value.text, input, '未確認: '));
    }
    for (const value of result.extracted.open) open.push(...openEntry(value.text, input, value.status === 'proposal' ? '提案・判断待ち: ' : '未解決: '));
  }
  // 旧版で本人が印を付けた可能性のある差異だけを、旧版同士の比較で残す。
  // 位置付きで読んだ作業要約は、前の報告と異なるというだけで問いを増やさない。
  // このプロジェクトの実績がない報告を差異とみなすと、残した現在地が同時に未解決にもなる。
  const legacy = summaries.filter(s => !s.result.segments && hasCurrent(s)), lastLegacy = legacy.at(-1);
  if (lastLegacy) {
    const latestTexts = new Set(lastLegacy.result.extracted.current.filter((item) => item.status === 'confirmed').map((item) => item.text));
    for (const old of legacy.slice(0, -1)) for (const item of old.result.extracted.current) {
      if (item.status === 'confirmed' && !latestTexts.has(item.text)) open.push(...openEntry(item.text, old.input, '過去の報告との差異（矛盾・時点差は未確認）: '));
    }
  }
  // 外した後にNOWの根拠から消えた項目も、戻せるように一覧へ残す。「別のプロジェクトの話」としてメモごとこのプロジェクトから外れた場合、
  // 読み直しで項目の本文が変わった場合、読み直した項目をさらに外して次の読み直しを待っている場合、訂正の整理で項目が変わった場合が当たる。
  // 新しい作業要約に置き換わって自然に外れた次の一手は載せない（完了・解決の報告と同じ）。
  const overlays = await readExclusionOverlays(vault);
  for (const r of resolved.values()) {
    if (r.action !== 'exclude' || !r.reason || items.has(r.item_key)) continue;
    const unit = unitsById.get(r.input_id), input = unit?.chain.root;
    // 行動は文面を直すと別の項目になり、直した後の行動として欄に戻る（外した記録は直す前の文面のもの）。
    if (!unit || !input || input.kind === 'action') continue;
    const detached = input.project !== projectId && overlays.wrongProjects.get(input.id)?.has(projectId) === true;
    if (!detached && r.section === 'next' && latest && latest.input.id !== input.id) continue;
    const reread = appliedReread(overlays, unit)?.resolution_ids.includes(r.id);
    items.set(r.item_key, { key: r.item_key, section: r.section, label: '', text: r.text, input_id: r.input_id, resolution: { id: r.id, at: r.created_at, source: r.source, action: 'exclude', reason: r.reason, ...(r.note ? { note: r.note } : {}), ...(r.not_doing_line ? { not_doing_line: r.not_doing_line } : {}) }, schedule: null });
    excluded.push(`- ${r.section === 'next' ? '次の一手: ' : '未解決: '}${plain(r.text)} ${ref(input)} — 理由: ${exclusionReasonText(r.reason, r.not_doing_line)}${r.note ? `（${plain(r.note)}）` : ''} / 本人報告 ${dateLabel(r.created_at, config.timezone)} ${r.id}${detached ? ' / このメモはこのプロジェクトから外しています' : reread ? ' / メモを読み直しました' : ' / いまの整理結果にはない項目です'}`);
  }
  const scheduled = effectiveSchedules((await readItemSchedules(vault)).records, projectId, [...items.values()], resolved).byKey;
  const efforts = effectiveEfforts((await readItemEfforts(vault)).records, projectId, [...items.values()], resolved);
  const contexts = effectiveContexts((await readItemContexts(vault)).records, projectId, [...items.values()], resolved);
  const references = effectiveReferences((await readItemReferences(vault)).records, projectId, [...items.values()], resolved);
  const waits = effectiveWaits((await readItemWaits(vault)).records, projectId, [...items.values()], resolved);
  const agendas = effectiveAgendas((await readItemAgendas(vault)).records, projectId, [...items.values()], resolved);
  const promises = effectivePromises((await readItemPromises(vault)).records, projectId, [...items.values()], resolved);
  const delegations = effectiveDelegations((await readItemDelegations(vault)).records, projectId, [...items.values()], resolved);
  const questions = effectiveQuestions((await readItemQuestions(vault)).records, projectId, [...items.values()], resolved);
  const choices = effectiveOptions((await readItemOptions(vault)).records, projectId, [...items.values()], resolved);
  // 節目の振り分けは、今の節目の並びにある節目だけを載せる（外した節目の項目は「節目なし」）。読めない記録はHOMEとdoctorで示し、ここでは付けない。
  let milestones = new Map<string, { id: string; milestone: string }>();
  try {
    const ids = new Set(latestMilestones((await readProjectMilestones(vault)).records, projectId)?.milestones.map(m => m.id) ?? []);
    if (ids.size) milestones = effectiveItemMilestones((await readItemMilestones(vault)).records, projectId, [...items.values()], resolved, ids);
  } catch { /* 上のとおり。 */ }
  const somedays = effectiveSomedays((await readItemSomedays(vault)).records, projectId, [...items.values()], resolved);
  const steps = effectiveSteps((await readItemSteps(vault)).records, projectId, [...items.values()], resolved);
  const blockRecords = (await readItemBlocks(vault)).records, blocks = effectiveBlocks(blockRecords, projectId, [...items.values()], resolved);
  const progress = effectiveProgress((await readItemProgress(vault)).records, projectId, [...items.values()], resolved, config);
  // 定例の続き具合は日付を付けた後に、今の繰り返しで数える（読めない記録はHOMEとdoctorで示し、ここでは付けない）。
  let roundRecords: { occurrences: ItemOccurrence[]; keeps: ItemRoundKeep[] } = { occurrences: [], keeps: [] };
  try { roundRecords = { occurrences: (await readItemOccurrences(vault)).records, keeps: (await readItemRoundKeeps(vault)).records }; } catch { /* 上のとおり。 */ }
  for (const item of items.values()) {
    const s = scheduled.get(item.key), e = efforts.get(item.key), w = waits.get(item.key), d = somedays.get(item.key);
    if (s) item.schedule = { id: s.id, due: s.due, review_after: s.review_after, ...listedRepeat(s.repeat), ...(s.firmness ? { firmness: s.firmness } : {}) };
    if (e) item.effort = e;
    const t = contexts.get(item.key);
    if (t) item.contexts = t;
    const f = references.get(item.key);
    if (f) item.references = f;
    if (w) item.waiting = w;
    // 話す相手は項目一覧にだけ載せる（NOWの行末には付けない。NOWは別AI向けのcontext・bundleの元になるため）。
    const a = agendas.get(item.key);
    if (a) item.agenda = a;
    // 頼まれたことの相手・AIに任せるときの相手とひとことも、項目一覧にだけ載せる（NOWの行末には印と日付だけを付ける）。
    const o = promises.get(item.key);
    if (o) item.promise = o;
    const l = delegations.get(item.key);
    if (l) item.delegation = l;
    // AIからの質問と答えも項目一覧にだけ載せる（NOWの行末には何も付けない）。
    const q = questions.get(item.key);
    if (q) item.question = q;
    // 選択肢の中身も項目一覧にだけ載せる（NOWの行末には件数だけを付ける）。
    const c = choices.get(item.key);
    if (c) item.options = c;
    const m = milestones.get(item.key);
    if (m) item.milestone = m;
    if (d) item.someday = d;
    const p = steps.get(item.key);
    if (p) item.steps = p;
    const b = blocks.get(item.key);
    if (b) item.after = b;
    const g = progress.get(item.key);
    if (g) item.progress = g;
  }
  // 本人が項目について書いたメモ。片付いた項目にも残す（件数・最後の日・メモのIDだけで、本文は項目の詳細で読む）。
  const notes = effectiveNotes(await readItemNotes(vault, inputs), projectId, [...items.values()], resolved, inputs, config);
  // メモが触れている項目（AIの推定）。項目の引き継ぎは、本人が選んだ「項目についてのメモ」と同じ規則で読む。
  const memoOwner = new Map(units.map(u => [u.chain.root.id, resolveProject(projects, u.chain.root.project)]));
  const relations = await relationNotes(vault, new Map(units.map(u => [u.chain.root.id, { latestId: u.chain.latest.id, occurredAt: u.chain.root.occurred_at }])));
  const related = effectiveNotes(relations.notes, projectId, [...items.values()], resolved, inputs, config);
  for (const [key, n] of notes) items.get(key)!.notes = n;
  attachRounds(projectId, [...items.values()], roundRecords.occurrences, roundRecords.keeps, config, convertedKeys);
  // 同じメモの同じ文面が「提案」と「未解決」の両方にあるときは、1行にまとめる（mergeProposalCopies）。
  // ほかの項目の「先に済ませること」に指されている行も、本人が扱った行として外さない（外すと先の項目が見当たらず、待っている項目が動けるように見えるため）。
  const blockTargets = blockTargetKeys(blockRecords);
  const copies = mergeProposalCopies(proposals, [...items.values()], converted, key => blockTargets.has(key) || [scheduled, efforts, contexts, references, waits, agendas, promises, delegations, questions, choices, milestones, somedays, steps, blocks, progress, notes].some(m => m.has(key)));
  for (const key of copies.openKeys) items.delete(key);
  open.splice(0, open.length, ...open.filter(r => !copies.openKeys.has(r.slice(r.lastIndexOf(mark) + 1))));
  // ほぼ同じ行（同じ文面・AIが同じことと判定した行）を代表の行へまとめ、欄から外す（item-folds.ts）。本人が扱った行はまとめない。
  const markedKey = (key: string) => blockTargets.has(key) || [scheduled, efforts, contexts, references, waits, agendas, promises, delegations, questions, choices, milestones, somedays, steps, blocks, progress, notes].some(m => m.has(key));
  const keptProposals = proposals.filter((_, i) => !copies.proposalIndexes.has(i)), foldAt = (inputId: string) => Date.parse(occurredAt.get(inputId) ?? '') || 0;
  const foldRows = new Map<string, FoldRow>();
  for (const i of items.values()) foldRows.set(i.key, { key: i.key, section: i.section, text: i.text, input_id: i.input_id, at: foldAt(i.input_id), own: i.action !== undefined, locked: markedKey(i.key), resolution: i.resolution ? { at: i.resolution.at, ...(i.resolution.action === 'exclude' ? { action: 'exclude' as const } : {}) } : null });
  for (const p of keptProposals) { const key = proposalFoldKey(projectId, p.input_id, p.text); if (!foldRows.has(key)) foldRows.set(key, { key, section: 'proposal', text: p.text, input_id: p.input_id, at: foldAt(p.input_id) }); }
  // 統合元（と、統合を取り消した後の統合先）で作ったまとめ・分けた記録は、そのプロジェクトIDで作ったキーなので、このプロジェクトのキーへ読み替える（下の「片付いたかも」と同じ範囲）。
  const windows = await closedMergeWindows(vault, mergeTargets(projects)), owners = [projectId, ...sources];
  const formerInto = [...windows.values()].flat().filter(w => owners.includes(w.from));
  const otherScopes = [...sources, ...new Set(formerInto.map(w => w.into))], foldAlias = new Map<string, string>();
  // 提案を「やることに確定」すると、提案の行は欄から消えて行動になる。その提案へのまとめは、行動へのまとめとして読む（言い換えの行が提案に戻らないように）。
  for (const i of items.values()) if (i.action?.from && !i.action.from.key) foldAlias.set(proposalFoldKey(projectId, i.action.from.input_id, i.action.from.text), i.key);
  for (const row of foldRows.values()) for (const other of otherScopes) {
    if (row.section === 'proposal') foldAlias.set(proposalFoldKey(other, row.input_id!, row.text), row.key);
    else foldAlias.set(itemKey(other, row.section as ItemSection, row.input_id!, row.text), row.key);
  }
  const scopeFolds = foldRecordsFor(await readFoldRecords(vault), [projectId, ...otherScopes], k => foldAlias.get(k) ?? k);
  const repeated = new Set<string>();
  for (const [key, { hit, section }] of again) if (foldRows.has(key) && !markedKey(key) && !scopeFolds.unfolded.has(key)) { repeated.add(key); foldRows.delete(key); items.delete(key); hide(hit, section); }
  open.splice(0, open.length, ...open.filter(r => !repeated.has(r.slice(r.lastIndexOf(mark) + 1))));
  const folded = computeScopeFolds([...foldRows.values()], scopeFolds);
  for (const key of folded.into.keys()) items.delete(key);
  const unfoldedRow = (r: string) => !folded.into.has(r.slice(r.lastIndexOf(mark) + 1));
  next.splice(0, next.length, ...next.filter(unfoldedRow)); open.splice(0, open.length, ...open.filter(unfoldedRow));
  const shownProposals = keptProposals.filter(p => { const key = proposalFoldKey(projectId, p.input_id, p.text); return !folded.into.has(key) && !repeated.has(key); }), proposalRows = shownProposals.map(p => p.row);
  // 欄に並ぶ提案の行は、項目一覧にも載せる（言い換えの判定に渡すため。item-dedupe.ts）。同じ行は1回だけ。
  const listedProposals = [...new Map(shownProposals.map(p => [proposalFoldKey(projectId, p.input_id, p.text), { key: proposalFoldKey(projectId, p.input_id, p.text), text: p.text.slice(0, 4000), input_id: p.input_id }])).values()].slice(0, 500);
  // 連絡待ちの印は行末に示す（相手の名前は載せない。NOWは別AI向けのcontext・bundleの元になるため。相手は項目一覧とHOMEに載せる）。
  // 「いつかやる」へ移した項目も、欄に置いたまま行末に示す（今は取り組まないことを、NOWを読む別AIにも伝える）。
  const dated = (rows: string[]) => rows.map(r => r.replace(new RegExp(`${mark}([a-f0-9]{64})$`), (_, key: string) => { const s = scheduled.get(key), e = efforts.get(key), t = contexts.get(key), f = references.get(key), w = waits.get(key), d = somedays.get(key), p = steps.get(key), b = blocks.get(key), g = progress.get(key), o = promises.get(key), l = delegations.get(key), c = choices.get(key), label = [d ? SOMEDAY_LABEL : '', o ? promiseLabel(o) : '', l ? delegationLabel(l) : '', w ? waitingLabel(w) : '', b ? blockedLabel(b) : '', g && !w && !d ? progressLabel(g) : '', s ? scheduleLabel(s) : '', e ? effortLabel(e) : '', t ? contextsLabel(t) : '', f ? referencesLabel(f) : '', p ? nowStepsLabel(p) : '', c ? optionsLabel(c) : ''].filter(Boolean).join('・'); return label ? ` — ${label}` : ''; }));
  next.splice(0, next.length, ...dated(next)); open.splice(0, open.length, ...dated(open));
  // 「片付いたかも」: 本人がこのプロジェクトを指定したメモの整理で、AIが示した既存項目。片付いていない項目にだけ付け、
  // 訂正が未反映のメモ・本人が「違う」と見送った組・最後の「未解決に戻す」より前の整理からは示さない。
  // 統合元で整理・見送りしたときの項目キーは統合元のIDで作られているため、同じ項目のこのプロジェクトでのキーへ対応付ける。
  // 統合を取り消した後は、統合していた間に統合先で見送った組も、このプロジェクトの見送りとして読む（完了報告・日付の読み替えと同じ期間）。
  const alias = new Map<string, string>();
  for (const item of items.values()) for (const other of [...sources, ...new Set(formerInto.map(w => w.into))]) alias.set(itemKey(other, item.section, item.input_id, item.text), item.key);
  // まとめた行を指す「片付いたかも」・作業の名指しは、代表の行のものとして読む。
  for (const [key, lead] of folded.into) if (items.has(lead)) alias.set(key, lead);
  const dismissals = await readHintDismissals(vault), dismissalIds = new Set(dismissals.map(d => d.id)), dismissedPairs = new Set(dismissals.map(d => `${d.item_key}\n${d.input_id}`));
  const dismissed = new Set(dismissals.filter(d => d.project_id === projectId || sources.includes(d.project_id) || formerInto.some(w => w.into === d.project_id && withinMergeWindow(windows, w.into, w.from, d.created_at))).map(d => dismissalKey(projectId, alias.get(d.item_key) ?? d.item_key, d.input_id)));
  const reopenedAt = new Map<string, number>();
  for (const r of resolutionRecords) if (r.project_id === projectId && r.action === 'reopen') reopenedAt.set(r.item_key, Math.max(reopenedAt.get(r.item_key) ?? 0, Date.parse(r.created_at)));
  const hinted: { item: NowItem; input: Input; quote: string }[] = [];
  for (const unit of units) {
    const { chain, receipt } = unit;
    if (chain.root.project !== projectId || unit.pendingCorrection || receipt?.status !== 'organized' || receipt.input_id !== chain.latest.id) continue;
    for (const hint of receipt.result?.resolution_hints ?? []) {
      const item = items.get(hint.item_key) ?? items.get(alias.get(hint.item_key) ?? '');
      if (!item || item.resolution || item.input_id === chain.root.id || dismissed.has(dismissalKey(projectId, item.key, chain.root.id))) continue;
      // このメモより後の根拠で改めて挙がった項目は、このメモでは片付いていない。
      if (evidenceBound(chain.root) < Date.parse(occurredAt.get(item.input_id) ?? chain.root.occurred_at)) continue;
      if (Date.parse(receipt.organized_at) <= (reopenedAt.get(item.key) ?? Number.NEGATIVE_INFINITY)) continue;
      if ((item.hints ??= []).some(h => h.input_id === chain.root.id) || item.hints.length >= 20) continue;
      item.hints.push({ input_id: chain.root.id, quote: hint.quote, at: receipt.organized_at });
      hinted.push({ item, input: chain.root, quote: hint.quote });
    }
  }
  // 作業したAIが作業要約で名指しした項目（worked_items）。最後に名指しした作業を項目に添え（経緯・取りかかり中の最後に動いた日・アプリの札）、
  // 「終えたかも」は片付いたかもの候補にもする。AIの読み取りと同じ作業要約・同じ項目なら1件にまとめ、本人が「違う」と見送った組・
  // 最後の「未解決に戻す」より前の整理・訂正が未反映の作業要約からは示さない（上の片付いたかもと同じ条件）。
  // AIの読み取りの候補と違い、統合元のプロジェクトで書いた作業要約の名指しも読む（キーはaliasで統合先の項目へ読み替える）。
  for (const unit of units) {
    const { chain, receipt } = unit, root = chain.root;
    if (!root.worked_items?.length || root.project === undefined || !owners.includes(root.project)) continue;
    const on = todayIn(config, new Date(root.occurred_at));
    for (const w of root.worked_items) {
      const item = items.get(w.key) ?? items.get(alias.get(w.key) ?? '');
      if (!item || item.resolution || item.input_id === root.id) continue;
      // この作業要約より後の根拠で改めて挙がった項目は、この作業の対象ではない。
      if (evidenceBound(root) < Date.parse(occurredAt.get(item.input_id) ?? root.occurred_at)) continue;
      if (!item.worked || item.worked.on < on || (item.worked.on === on && item.worked.input_id < root.id)) item.worked = { on, input_id: root.id, state: w.state, ...(root.tool ? { tool: root.tool } : {}) };
      if (w.state !== 'maybe-done' || w.quote === undefined) continue;
      if (unit.pendingCorrection || receipt?.status !== 'organized' || receipt.input_id !== chain.latest.id) continue;
      if (dismissed.has(dismissalKey(projectId, item.key, root.id))) continue;
      if (Date.parse(receipt.organized_at) <= (reopenedAt.get(item.key) ?? Number.NEGATIVE_INFINITY)) continue;
      if ((item.hints ??= []).some(h => h.input_id === root.id) || item.hints.length >= 20) continue;
      item.hints.push({ input_id: root.id, quote: w.quote, at: receipt.organized_at });
      hinted.push({ item, input: root, quote: w.quote });
    }
  }
  for (const item of items.values()) if (item.hints && !item.hints.length) delete item.hints;
  // まとめた行のつながりは代表の行に載せる。「片付いたかも」で示したメモと、本人が「違う」と見送った組は除く。
  // 統合していた間に統合先の項目へつながった、統合元を指定したメモは、統合を取り消したら統合先に残さない。
  const relatedTo = new Map<NowItem, NowItemRelated[]>();
  for (const [key, { input_ids }] of related) {
    const item = items.get(key) ?? items.get(folded.into.get(key) ?? '');
    if (!item) continue;
    const list = relatedTo.get(item) ?? relatedTo.set(item, []).get(item)!;
    for (const r of input_ids.map(relations.relationOf)) if (r.memo_id !== item.input_id && !(r.project_id === projectId && memoOwner.get(r.memo_id) !== projectId) && !(r.dismissal_id && dismissalIds.has(r.dismissal_id)) && !dismissedPairs.has(`${r.item_key}\n${r.memo_id}`) && !item.hints?.some(h => h.input_id === r.memo_id) && !dismissed.has(dismissalKey(projectId, item.key, r.memo_id)) && !list.some(x => x.input_id === r.memo_id)) list.push({ input_id: r.memo_id, quote: r.quote });
  }
  for (const [item, list] of relatedTo) if (list.length) item.related = list.sort((a, b) => Date.parse(occurredAt.get(b.input_id) ?? '') - Date.parse(occurredAt.get(a.input_id) ?? '') || b.input_id.localeCompare(a.input_id)).slice(0, ITEM_RELATIONS_LISTED);
  hinted.sort((a, b) => Date.parse(b.input.occurred_at) - Date.parse(a.input.occurred_at) || a.input.id.localeCompare(b.input.id));
  const hintRows = hinted.map(({ item, input, quote }) => `- ${item.label || (item.section === 'next' ? '次の一手: ' : '未解決: ')}${plain(item.text)} ← 「${plain(quote)}」 ${ref(input)}`);
  const declinedList = declinedEntries(declines, projectId, hidden);
  const fallback = '- 不明（根拠となる入力がありません）';
  // 欄が空になった理由。誤りとして外した項目だけで空になったときは、完了・解決と書かない。
  const closedNote = (section: ItemSection, reported: string) => [...items.values()].some(i => i.section === section && i.resolution && i.resolution.action !== 'exclude') ? reported : '誤りとして外した項目のみ';
  // 本人が書いた望む結果・やらないことを先頭に置く（定義を変えたときと、手で書き換えた定義をcycleで見つけたときに作り直す）。
  const auto = `\n${definitionSections(projects.find(p => p.id === projectId))}# 現在地\n${current.join('\n') || fallback}\n\n${currentDraftSection(draft, config, id => ref(unitsById.get(id)!.chain.root))}# 次の一手\n${next.join('\n') || ((latest || actions.some(u => actionSection(u.chain.root) === 'next')) && [...items.values()].some(i => i.section === 'next') ? `- 残っている次の一手はありません（${closedNote('next', '完了報告済み')}）` : fallback)}\n\n## 提案\n${[...new Set(proposalRows)].join('\n') || '- 提案はありません'}\n\n# 未解決\n${[...new Set(open)].join('\n') || ([...items.values()].some(i => i.section === 'open') ? `- 残っている未解決はありません（${closedNote('open', '解決報告済み')}）` : '- 不明（未解決事項の確認が必要です）')}\n${hintRows.length ? `\n# 片付いたかも（AI推定・本人の確認待ち）\nメモの記述から、片付いた可能性がある項目です。AIの推定で、まだ完了・解決にはしていません。アプリで確認するか、\`ctx item list\`でキーを確かめて\`ctx item resolve\`（違う場合は\`ctx item dismiss-hint\`）を使ってください。\n${hintRows.join('\n')}\n` : ''}${done.length ? `\n# 解決済み・完了（本人報告）\n${done.join('\n')}\n` : ''}${excluded.length ? `\n# 誤りとして外した項目（本人報告）\nAIの読み違いなどとして、本人が外した項目です。完了・解決ではありません。理由と一言は、次からの整理でAIへ渡します。戻すときはアプリか\`ctx item reopen\`を使ってください。\n${excluded.join('\n')}\n` : ''}${declinedList.length ? `\n# やらないと断った候補（本人）\nAIの候補のうち、本人が「やらない」と断ったものです。同じ内容を、もう一度提案しないでください。戻すときはアプリか\`ctx item restore-candidate\`を使ってください。\n${declinedSectionRows(declinedList, plain, at => dateLabel(at, config.timezone)).join('\n')}\n` : ''}${folded.entries.length ? `\n# まとめた似た行（自動）\nほぼ同じ内容の行を、→の先の行へまとめました。欄には→の先の行だけを載せています。分けるときはアプリか\`ctx item unfold\`を使ってください。\n${foldSectionRows(folded.entries, plain).join('\n')}\n` : ''}`;
  // AIが付けた一覧用の見出し（item-titles.ts）。もとの文（text）はそのまま載せる。
  const titles = await readItemTitles(vault);
  for (const item of items.values()) { const title = titleOf(titles, item.text); if (title) item.title = title; }
  const titledProposals = listedProposals.map(p => { const title = titleOf(titles, p.text); return title ? { ...p, title } : p; });
  // 項目一覧はNOWの手動編集と無関係に、常に最新の整理結果から書き直す。
  await vault.write(nowItemsPath(projectId), JSON.stringify({ schema_version: 1, project: projectId, generated_at: generatedAt, items: [...items.values()], ...(written ? { current: { id: written.id, lines: written.lines, written_at: written.written_at } } : {}), ...(draft ? { current_draft: draft } : {}), ...(folded.entries.length ? { folds: folded.entries.slice(0, 2000) } : {}), ...declinedFields(declinedList), ...(titledProposals.length ? { proposals: titledProposals } : {}) }, null, 2) + '\n');
  await recordNowDayStartLocked(vault, projectId, config.dayStartHour, generatedAt);
  // NOWは書く直前に読み、手編集の有無を判定する（読んでから書くまでの間に同期で届いた手編集を上書きしにくくする）。
  const relative = `10_projects/${projectId}/NOW.md`; const existing = await vault.read(relative);
  let before = `${manualPlaceholder}\n\n`; let after = '\n'; let oldMeta: Record<string, unknown> = {}; let conflict = false;
  if (existing !== undefined) {
    // 前書きが壊れていても、本文は読める範囲で扱う（生成版に戻すときに手で書いた行を残すため）。
    let body = existing.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n/, '');
    try { const parsed = parseMarkdown(existing); oldMeta = parsed.meta; body = parsed.text; } catch { conflict = true; }
    const region = autoRegion(body);
    if (region) { before = region.before; after = region.after; conflict ||= oldMeta.generated_hash !== `sha256:${hash(region.auto)}`; }
    else {
      conflict = true;
      // 生成版に戻す場合も、目印が欠けて自動領域を決められないNOWの手書きは消さず、手動領域へ残す。
      if (options.overwriteAuto) {
        let baseline = ''; try { const saved: unknown = JSON.parse((await vault.read(nowBaselinePath(projectId))) ?? 'null'); if (saved && typeof saved === 'object' && typeof (saved as { auto?: unknown }).auto === 'string') baseline = (saved as { auto: string }).auto; } catch { /* 基準がなければ今回の生成版とだけ比べる。 */ }
        ({ before, after } = salvageManualRegions(body, [auto, baseline]));
      }
    }
    if (options.overwriteAuto) conflict = false;
  }
  // 定例の回を最後に完了した日時。メモを書かずに定例をこなしているプロジェクトを、HOME・週次レビュー・アプリが「停滞」としないために載せる。
  // 完了した回のないプロジェクトには載せない（定例を使っていないプロジェクトのNOWを書き換えない）。見送りは数えない。統合元の回は、読み替えで統合先のものとして数える。
  const moveRecords = await readMoveRecords(vault), lastOccurrence = lastOccurrenceAt(moveRecords, projectId);
  const { last_occurrence_at: _previousOccurrence, last_moved_at: _previousMoved, last_moved_by: _previousMovedBy, ...keptMeta } = oldMeta;
  const lastEvidence = [...evidence.map(e => e.input.occurred_at), ...actions.map(u => u.chain.root.occurred_at)].sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1) ?? null;
  // 項目を片付けた・現在地を書いた日時が、最終根拠と定例の完了より新しいときだけ載せる（ほかのプロジェクトのNOWを書き換えない）。
  const personMove = newerMove(lastPersonMove(moveRecords, projects, projectId), lastEvidence, lastOccurrence);
  const meta = { ...keptMeta, schema_version: 1, project: projectId, generated_by: { model: 'deterministic-writer', prompt_version: 1 }, generated_at: generatedAt, last_evidence_at: lastEvidence, input_ids: [...evidence.map(({ input }) => input.id), ...actions.map(u => u.chain.root.id)], verified: false, generated_hash: `sha256:${hash(auto)}`, ...(lastOccurrence ? { last_occurrence_at: lastOccurrence } : {}), ...(personMove ? { last_moved_at: personMove.at, last_moved_by: personMove.by } : {}) };
  const content = markdown(meta, `${before}${autoStart}${auto}${autoEnd}${after}`);
  if (conflict) return { path: relative, conflict: await stashConflictLocked(vault, `NOW.${projectId}`, content) };
  await vault.write(relative, content);
  // 手で書き換えられたときに「どこを変えたか」を示せるよう、書いた自動領域を基準として残す（NOW.mdのgenerated_hashと対応）。
  await vault.write(nowBaselinePath(projectId), JSON.stringify({ schema_version: 1, project: projectId, generated_hash: meta.generated_hash, auto }) + '\n');
  return { path: relative };
}

/**
 * 同じメモの同じ文面が「提案」と「未解決」の両方にあるときに、どちらを外すかを決める。
 * AIがタスクと読んだメモを、同じ文面の未確認の次の一手としても抜き出したときなどに起きる。
 * 未解決の行（項目キーがあり、完了・解決・外す・日付などの印・「片付いたかも」・「やることに確定」を扱える）を残し、提案の行を外す。
 * 未解決の行を解決にしていれば提案の行も外す。誤りとして外していれば、提案の行は残す。
 * ただし、キーのない提案の行を既に「やることに確定」していて（[converted]）、本人が未解決の行を片付けておらず印も付けていなければ、
 * 未解決の行は行動の写しなので外す（項目一覧からも外す）。片付けたか印を付けた行は、本人が扱った行として残す。
 * 文面は行動の元の行の照合と同じく、そのまま比べる。
 */
export function mergeProposalCopies(proposals: readonly { input_id: string; text: string }[], items: readonly NowItem[], converted: ReadonlySet<string>, marked: (key: string) => boolean): { openKeys: Set<string>; proposalIndexes: Set<number> } {
  const copied = new Set<string>(), openKeys = new Set<string>();
  for (const item of items) {
    if (item.section !== 'open' || item.action) continue;
    const ref = sourceRef(item.input_id, item.text);
    if (converted.has(ref) && item.resolution === null && !marked(item.key)) openKeys.add(item.key);
    // 誤りとして外した未解決は、その読み方を外しただけなので、提案の行は残す（重複を外した人の提案を消さない）。
    else if (item.resolution?.action !== 'exclude') copied.add(ref);
  }
  return { openKeys, proposalIndexes: new Set(proposals.flatMap((p, i) => copied.has(sourceRef(p.input_id, p.text)) ? [i] : [])) };
}

/** NOWの先頭に置く、本人が書いた望む結果とやらないことの欄。 */
const definitionSections = (project: Pick<Project, 'outcome' | 'not_doing'> | undefined): string => outcomeSection(project?.outcome) + notDoingSection(project?.not_doing);
/**
 * NOWの先頭の望む結果・やらないことの欄が、今の定義と違うか（手で書き換えた定義をcycleで反映するため）。
 * 自動領域が手で変えられたNOWは対象にしない（作り直すと競合の退避になるため。競合を片付けるときに反映される）。
 */
export async function nowOutcomeOutdated(vault: Vault, project: Project): Promise<boolean> {
  const raw = await vault.read(`10_projects/${project.id}/NOW.md`); if (raw === undefined) return false;
  try {
    const parsed = parseMarkdown(raw), region = autoRegion(parsed.text);
    if (!region || parsed.meta.generated_hash !== `sha256:${hash(region.auto)}`) return false;
    return !region.auto.startsWith(`\n${definitionSections(project)}# 現在地\n`);
  } catch { return false; }
}
/**
 * NOWに載せた本人の現在地が、今効いている記録と合っていないプロジェクトのID。記録した後・NOWを作り直す前に止まったときのために、cycleで合わせる。
 * 自動領域が手で変えられたNOWでも項目一覧は書き直しているので、そちらと比べる（作り直しを繰り返さない）。
 */
export async function projectCurrentsOutdated(vault: Vault, projects: Project[]): Promise<Set<string>> {
  const outdated = new Set<string>();
  let records: ProjectCurrentRecord[];
  try { records = (await readProjectCurrents(vault)).records; } catch { return outdated; }
  // 一度も書いていないプロジェクトは確かめない。
  for (const id of new Set(records.flatMap(r => [r.project_id, resolveProject(projects, r.project_id)]))) {
    try { const listed = await readNowItems(vault, id); if (listed?.current?.id !== effectiveProjectCurrent(records, projects, id)?.id) outdated.add(id); } catch { /* 読めない項目一覧はdoctorで示す。 */ }
  }
  return outdated;
}
/** プロジェクトの動きを数える記録。すべてのプロジェクトを確かめるときは、1回だけ読んで使い回す。 */
interface MoveRecords { occurrences: ItemOccurrence[]; resolutions: ItemResolution[]; currents: ProjectCurrentRecord[] }
/** 完了・現在地の記録を読めないときは、ないものとして数える（HOMEとdoctorで示す）。 */
async function readMoveRecords(vault: Vault): Promise<MoveRecords> {
  const optional = async <T>(read: () => Promise<T[]>): Promise<T[]> => { try { return await read(); } catch { return []; } };
  return { occurrences: (await readItemOccurrences(vault)).records, resolutions: await optional(() => readItemResolutions(vault)), currents: await optional(async () => (await readProjectCurrents(vault)).records) };
}
/** 定例の回を最後に完了した日時（記録から。統合元の回は統合先のものとして数え、見送りは数えない）。完了した回がなければundefined。 */
function lastOccurrenceAt({ occurrences }: MoveRecords, projectId: string): string | undefined {
  return occurrences.filter(o => o.action === 'done' && o.project_id === projectId).map(o => o.created_at).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1);
}
/** メモ・行動の追加・定例のほかに、本人がプロジェクトを動かした日時。done: 項目を完了・解決にした / current: 現在地を書いた。 */
export interface PersonMove { at: string; by: 'done' | 'current' }
/**
 * 項目の完了・解決か、現在地の記入の新しいほう。取り消した完了（未解決に戻した）・誤りとして外した項目・下げた現在地は数えない。
 * 統合元の記録は統合先のものとして読み替える。
 */
function lastPersonMove({ resolutions, currents }: MoveRecords, projects: Project[], projectId: string): PersonMove | undefined {
  const moves: PersonMove[] = [], current = effectiveProjectCurrent(currents, projects, projectId);
  for (const r of activeResolutions(resolutions, projectId).values()) if (r.action === 'resolve') moves.push({ at: r.created_at, by: 'done' });
  if (current) moves.push({ at: current.written_at, by: 'current' });
  return moves.sort((a, b) => Date.parse(a.at) - Date.parse(b.at)).at(-1);
}
const newerMove = (move: PersonMove | undefined, ...others: (string | null | undefined)[]): PersonMove | undefined => move && others.every(at => !at || Date.parse(move.at) > Date.parse(at)) ? move : undefined;
/**
 * NOWのlast_occurrence_at・last_moved_atが、定例の回・項目の完了・現在地の記録と合っていないプロジェクトのID。この欄を書く前の版で作ったNOW（更新前に回を完了したプロジェクト）を
 * cycleで作り直し、次の回を完了するまで「停滞」と出続けないようにする。統合・取り消しで読み替えが変わったときも合わせる。
 * 自動領域が手で変えられたNOWは対象にしない（{@link nowOutcomeOutdated}と同じ）。
 */
export async function nowActivitiesOutdated(vault: Vault, projects: Project[]): Promise<Set<string>> {
  const outdated = new Set<string>();
  let records: MoveRecords;
  try { records = await readMoveRecords(vault); } catch { return outdated; }
  for (const p of projects) if (await nowActivityOutdated(vault, records, projects, p.id)) outdated.add(p.id);
  return outdated;
}
async function nowActivityOutdated(vault: Vault, records: MoveRecords, projects: Project[], projectId: string): Promise<boolean> {
  const raw = await vault.read(`10_projects/${projectId}/NOW.md`); if (raw === undefined) return false;
  try {
    const parsed = parseMarkdown(raw), region = autoRegion(parsed.text);
    if (!region || parsed.meta.generated_hash !== `sha256:${hash(region.auto)}`) return false;
    const { last_evidence_at: evidence, last_occurrence_at: written, last_moved_at: movedAt } = parsed.meta, occurrence = lastOccurrenceAt(records, projectId);
    const moved = newerMove(lastPersonMove(records, projects, projectId), typeof evidence === 'string' ? evidence : undefined, occurrence);
    return (typeof written === 'string' ? written : undefined) !== occurrence || (typeof movedAt === 'string' ? movedAt : undefined) !== moved?.at;
  } catch { return false; }
}
/**
 * プロジェクトが最後に動いた日時（NOW.mdから読む）。evidenceは最終根拠、occurrenceは定例の回を最後に完了した日時、movedは項目の完了・現在地の記入の日時（evidence・occurrenceより新しいときだけ）、latestは最も新しいもの。
 * 「停滞」と「最近動いた順」はlatestで判断する（メモを書かずに項目や定例を片付けているプロジェクトを止まっているとしない）。未生成・解析不能なら空。
 */
export async function projectActivity(vault: Vault, projectId: string): Promise<{ evidence?: string; occurrence?: string; moved?: PersonMove; latest?: string }> {
  const raw = await vault.read(`10_projects/${projectId}/NOW.md`); if (raw === undefined) return {};
  try {
    const meta = parseMarkdown(raw).meta, time = (value: unknown) => typeof value === 'string' && Number.isFinite(Date.parse(value)) ? value : undefined;
    const evidence = time(meta.last_evidence_at), occurrence = time(meta.last_occurrence_at), movedAt = time(meta.last_moved_at);
    const moved = movedAt && (meta.last_moved_by === 'done' || meta.last_moved_by === 'current') ? { at: movedAt, by: meta.last_moved_by } as PersonMove : undefined;
    const latest = [evidence, occurrence, moved?.at].filter((x): x is string => x !== undefined).sort((a, b) => Date.parse(a) - Date.parse(b)).at(-1);
    return { ...(evidence ? { evidence } : {}), ...(occurrence ? { occurrence } : {}), ...(moved ? { moved } : {}), ...(latest ? { latest } : {}) };
  } catch { return {}; }
}
/** 停滞の表示に添える、最後に動いたきっかけの名前。 */
export const personMoveLabels: Record<PersonMove['by'], string> = { done: '項目の完了', current: '現在地の記入' };
/** NOW.mdの最終根拠日時。未生成・解析不能なら未定（HOME・ふりかえり・作業記録の下書きで共通）。 */
export async function lastEvidenceAt(vault: Vault, projectId: string): Promise<string | undefined> { return (await projectActivity(vault, projectId)).evidence; }

export async function rebuildNow(config: HubConfig, projectId: string): Promise<{ path: string; conflict?: string }> {
  const vault = new Vault(config);
  return vault.withLock(async () => {
    if (!(await readProjects(config)).some((project) => project.id === projectId)) throw new Error('プロジェクトが見つかりません');
    return rebuildNowLocked(vault, config, projectId, await readInputs(config), await readReceipts(config));
  });
}
