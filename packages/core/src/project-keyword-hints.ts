import { z } from 'zod';
import { ulid } from 'ulid';
import { Vault } from './storage.js';
import { assertNotMerged, mergeTargets, normalizeName, projectIdSchema, readProjects } from './projects.js';
import { lifecycleOf } from './project-status.js';
import { readEffectiveInputs, type EffectiveInput } from './effective-inputs.js';
import { inspectPeople } from './people.js';
import { redactText, secretSettings } from './secrets.js';
import type { HubConfig, Project } from './types.js';

/**
 * プロジェクトのキーワードの候補。プロジェクトを指定せずに書いたメモは、名前・別名・キーワードと望む結果を手がかりにAIが結び付ける。
 * 本人がプロジェクトを決めたメモ（保存時の指定と、続きとして書いたときの引き継ぎ）のうち、名前・別名・キーワードのどれも本文に出てこないもの
 * （手がかりのないメモ）から、繰り返し出る語をモデルを使わずに拾い、本人が「加える」（定義の変更）か「候補にしない」を選べるようにする。
 * - 語は、カタカナ3文字以上の連なり・英数字3文字以上の語（文字を含むもの）・漢字2〜6文字の連なり。辞書もモデルも使わない。
 * - 手がかりのないメモ KEYWORD_HINT_MIN_MEMOS 件以上に出て、ほかのプロジェクトのメモでの件数が自分の半分未満の語を、出たメモの多い順に KEYWORD_HINTS_MAX 件まで。
 * - 本文は伏せ字を通してから語を切り出し、URL・#タグ・伏せ字は語にしない。登録した人の名前と呼び名、どのプロジェクトの名前・別名・キーワード・IDにある語も候補にしない。
 * - 一覧（90_system/project-keyword-hints.json）には語と件数と根拠のメモIDだけを置く（本文は置かない）。内容が変わったときだけ書く。
 * - AIは候補を作らず、自動では加えない。「候補にしない」は本人の記録（90_system/keyword-hint-dismissals/）で、どの端末でも次から出さない。
 */
export const KEYWORD_HINT_WINDOW_DAYS = 90;
export const KEYWORD_HINT_MIN_MEMOS = 3;
export const KEYWORD_HINTS_MAX = 5;
/** 根拠として一覧に置くメモIDの上限（語ごと、新しい順）。 */
export const KEYWORD_HINT_INPUTS_MAX = 10;
export const KEYWORD_HINT_TERM_CHARS = 100;
export const keywordHintsPath = '90_system/project-keyword-hints.json';
const dismissalDir = '90_system/keyword-hint-dismissals';

/** どのプロジェクトのメモにもよく出る語。候補にしても手がかりにならないので除く（ほかのプロジェクトとの比べ方だけでは、プロジェクトが1つのときに残るため）。 */
const COMMON_TERMS = new Set([
  '確認', '対応', '作業', '予定', '今日', '明日', '昨日', '来週', '今週', '先週', '来月', '今月', '自分', '必要', '場合', '時間', '問題', '内容', '方法', '部分', '結果',
  '次回', '前回', '連絡', '相談', '準備', '検討', '整理', '記録', '資料', '共有', '報告', '進捗', '完了', '開始', '終了', '変更', '追加', '削除', '修正', '一覧', '最近', '全部',
  'メモ', 'プロジェクト', 'タスク', 'スケジュール', 'ミーティング', 'チェック', 'リスト', 'アイデア',
  'the', 'and', 'for', 'with', 'this', 'that', 'from', 'have', 'are', 'was', 'not', 'you', 'todo', 'memo', 'http', 'https', 'www', 'com',
]);

/** 比べるための語の形（NFKCと小文字）。 */
export const keywordTermKey = (term: string): string => normalizeName(term);

/** 本文から語を切り出す（比べる形 → 最初に出てきた書き方）。URL・#タグ・伏せ字は除いてから切り出す。 */
export function keywordTerms(text: string): Map<string, string> {
  const visible = text.normalize('NFKC')
    .replace(/https?:\/\/\S+/g, ' ')
    .replace(/\[伏せ字:[^\]]*\]/g, ' ')
    .replace(/#[^\s#]+/g, ' ')
    .replace(/\]\([^)]*\)/g, ' ');
  const terms = new Map<string, string>();
  // 「候補にしない」で送れる長さ（KEYWORD_HINT_TERM_CHARS）を超える語（ハッシュなど）は語にしない。
  const add = (term: string) => { const key = keywordTermKey(term); if (Array.from(term).length <= KEYWORD_HINT_TERM_CHARS && !COMMON_TERMS.has(key) && !terms.has(key)) terms.set(key, term); };
  // カタカナの連なりは先頭の長音記号を除く（「ーーーア」は語にしない）。漢字の連なりは「ヶ」「ヵ」「々」「〆」を含めて1つに数え（「三ヶ月後」から「月後」を拾わない）、漢字を含まないものは語にしない。
  for (const [run] of visible.matchAll(/[\p{Script=Katakana}ー]+/gu)) { const term = run.replace(/^ー+/, ''); if (Array.from(term).length >= 3) add(term); }
  for (const [word] of visible.matchAll(/[A-Za-z0-9]+/g)) if (word.length >= 3 && /[A-Za-z]/.test(word)) add(word);
  for (const [run] of visible.matchAll(/[\p{Script=Han}々〆ヶヵ]+/gu)) { const n = Array.from(run).length; if (n >= 2 && n <= 6 && /[^々〆ヶヵ]/u.test(run)) add(run); }
  return terms;
}

const hintSchema = z.object({ term: z.string(), memos: z.number().int().positive(), others: z.number().int().nonnegative(), input_ids: z.array(z.string()).max(KEYWORD_HINT_INPUTS_MAX) }).strict();
/** hintlessは手がかりのないメモの数（期間内）。候補のあるプロジェクトだけを、プロジェクトの登録の順に並べる。 */
const projectHintsSchema = z.object({ project_id: projectIdSchema, title: z.string(), hintless: z.number().int().nonnegative(), hints: z.array(hintSchema).min(1).max(KEYWORD_HINTS_MAX) }).strict();
export const keywordHintsSchema = z.object({
  schema_version: z.literal(1), generated_at: z.string().datetime({ offset: true }),
  window_days: z.number().int().positive(), min_memos: z.number().int().positive(),
  projects: z.array(projectHintsSchema),
}).strict();
export type KeywordHints = z.infer<typeof keywordHintsSchema>;
export type ProjectKeywordHints = z.infer<typeof projectHintsSchema>;

export const keywordHintDismissalIdSchema = z.string().regex(/^KHD-[0-9A-HJKMNP-TV-Z]{26}$/);
export const keywordHintTermSchema = z.string().min(1).max(KEYWORD_HINT_TERM_CHARS).regex(/^[^\p{Cc}\u2028\u2029]+$/u).refine(v => v.trim() === v, '前後の空白は付けられません');
export const keywordHintDismissalSchema = z.object({
  schema_version: z.literal(1), id: keywordHintDismissalIdSchema, project_id: projectIdSchema, term: keywordHintTermSchema,
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(200).optional(), created_at: z.string().datetime({ offset: true }),
}).strict();
export type KeywordHintDismissal = z.infer<typeof keywordHintDismissalSchema>;

/** 「候補にしない」の記録。読めない記録はproblemsに返し、ほかの記録で一覧を作る（HOMEとdoctorで示す）。 */
export async function readKeywordHintDismissals(vault: Vault): Promise<{ records: KeywordHintDismissal[]; problems: string[] }> {
  const records: KeywordHintDismissal[] = [], problems: string[] = [];
  for (const path of await vault.files(dismissalDir)) {
    if (!/^90_system\/keyword-hint-dismissals\/KHD-[0-9A-HJKMNP-TV-Z]{26}\.json$/.test(path)) continue;
    try {
      const record = keywordHintDismissalSchema.parse(JSON.parse((await vault.read(path))!));
      if (path !== `${dismissalDir}/${record.id}.json`) throw new Error();
      records.push(record);
    } catch { problems.push(path); }
  }
  return { records: records.sort((a, b) => a.id.localeCompare(b.id)), problems };
}

/** プロジェクトの名前・別名・キーワード・IDが本文に出てくるか（NFKCと小文字で比べる）。 */
const mentions = (text: string, project: Project) => [project.id, project.title, ...project.aliases, ...project.keywords].map(normalizeName).some(n => mentioned(text, n));
/** 英数字で始まる・終わる名前は、前後が英数字でないときだけ出てきたとみなす（IDの「hub」がURLの「github」に一致しない）。和文は含まれていれば一致。 */
function mentioned(text: string, name: string): boolean {
  if (!name) return false;
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + 1)) {
    const before = text[at - 1] ?? '', after = text[at + name.length] ?? '';
    if ((/^[a-z0-9]/.test(name) && /[a-z0-9]/.test(before)) || (/[a-z0-9]$/.test(name) && /[a-z0-9]/.test(after))) continue;
    return true;
  }
  return false;
}

export interface KeywordHintSources { projects: Project[]; effective: EffectiveInput[]; people: { name: string; aliases: string[] }[]; dismissals: KeywordHintDismissal[] }

/** 候補を計算する（書き込まない）。 */
export function buildKeywordHints(config: HubConfig, sources: KeywordHintSources, now = new Date()): KeywordHints {
  const { projects, effective, people, dismissals } = sources, merged = mergeTargets(projects), settings = secretSettings(config);
  const since = now.getTime() - KEYWORD_HINT_WINDOW_DAYS * 86_400_000;
  // どのプロジェクトの名前・別名・キーワード・IDにある語と、登録した人の名前と呼び名は候補にしない。
  const known = new Set([...projects.flatMap(p => [p.id, p.title, ...p.aliases, ...p.keywords]), ...people.flatMap(p => [p.name, ...p.aliases])].map(keywordTermKey));
  // 人の名前は、名前・呼び名の一部（「山田太郎」の「山田」）や、名前を含む語（「田中さん」）も候補にしない（キーワードはAIへ渡るため）。
  const names = people.flatMap(p => [p.name, ...p.aliases]).map(keywordTermKey).filter(n => Array.from(n).length >= 2);
  const personal = (key: string) => names.some(n => n.includes(key) || key.includes(n));
  const dismissed = new Set(dismissals.map(d => `${merged.get(d.project_id) ?? d.project_id}\n${keywordTermKey(d.term)}`));
  // 期間内の、本人がプロジェクトを決めたメモ（統合元のものは統合先のメモとして数える）。新しい順。
  const memos = effective
    .filter(u => u.chain.root.kind === 'memo' && u.chain.root.project !== undefined && Date.parse(u.chain.root.occurred_at) >= since && Date.parse(u.chain.root.occurred_at) <= now.getTime())
    .map(u => ({ id: u.chain.root.id, at: u.chain.root.occurred_at, project: merged.get(u.chain.root.project!) ?? u.chain.root.project!, text: redactText(u.chain.latest.text, settings).text }))
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at) || b.id.localeCompare(a.id))
    .map(m => ({ ...m, terms: keywordTerms(m.text), normalized: m.text.normalize('NFKC').toLocaleLowerCase() }));
  // 語ごとの、プロジェクトごとのメモの数（手がかりの有無によらない。ほかのプロジェクトとの比べに使う）。
  const byProject = new Map<string, Map<string, number>>();
  for (const m of memos) {
    const counts = byProject.get(m.project) ?? new Map<string, number>();
    byProject.set(m.project, counts);
    for (const key of m.terms.keys()) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const result: ProjectKeywordHints[] = [];
  for (const project of projects) {
    if (merged.has(project.id) || lifecycleOf(project) !== 'active') continue;
    // 統合元の名前・別名・キーワードは統合先に足されているので、統合先の定義だけで手がかりを判断する。
    const hintless = memos.filter(m => m.project === project.id && !mentions(m.normalized, project));
    if (hintless.length < KEYWORD_HINT_MIN_MEMOS) continue;
    const found = new Map<string, { term: string; ids: string[] }>();
    for (const m of hintless) for (const [key, term] of m.terms) {
      const entry = found.get(key) ?? { term, ids: [] };
      found.set(key, entry);
      entry.ids.push(m.id);
    }
    const others = (key: string) => [...byProject].reduce((n, [id, counts]) => id === project.id ? n : n + (counts.get(key) ?? 0), 0);
    const hints = [...found]
      .filter(([key, e]) => e.ids.length >= KEYWORD_HINT_MIN_MEMOS && !known.has(key) && !personal(key) && !dismissed.has(`${project.id}\n${key}`) && others(key) * 2 < e.ids.length)
      .map(([key, e]) => ({ term: e.term, memos: e.ids.length, others: others(key), input_ids: e.ids.slice(0, KEYWORD_HINT_INPUTS_MAX) }))
      .sort((a, b) => b.memos - a.memos || a.others - b.others || keywordTermKey(a.term).localeCompare(keywordTermKey(b.term)))
      .slice(0, KEYWORD_HINTS_MAX);
    if (hints.length) result.push({ project_id: project.id, title: project.title, hintless: hintless.length, hints });
  }
  return { schema_version: 1, generated_at: now.toISOString(), window_days: KEYWORD_HINT_WINDOW_DAYS, min_memos: KEYWORD_HINT_MIN_MEMOS, projects: result };
}

/** 一覧を読む。ない・読めなければundefined。 */
export async function readKeywordHints(vault: Vault): Promise<KeywordHints | undefined> {
  const raw = await vault.read(keywordHintsPath);
  if (raw === undefined) return undefined;
  try { return keywordHintsSchema.parse(JSON.parse(raw)); } catch { return undefined; }
}

/**
 * Writerロックを持つ呼び出し元から使う。候補の一覧を書く（内容が変わったときだけ。候補がなくても空の一覧を書き、端末が対応した本体だと分かるようにする）。
 * 「候補にしない」の記録に読めないものがあれば、読めたものだけで作り、problemsに返す。
 */
export async function rebuildKeywordHintsLocked(config: HubConfig, vault: Vault, now = new Date(), inputs: { projects?: Project[]; effective?: EffectiveInput[] } = {}): Promise<{ hints: KeywordHints; problems: string[] }> {
  const projects = inputs.projects ?? await readProjects(config), effective = inputs.effective ?? await readEffectiveInputs(config);
  const people = (await inspectPeople(vault)).people, { records, problems } = await readKeywordHintDismissals(vault);
  const hints = buildKeywordHints(config, { projects, effective, people, dismissals: records }, now), old = await readKeywordHints(vault);
  if (old && JSON.stringify({ ...old, generated_at: '' }) === JSON.stringify({ ...hints, generated_at: '' })) return { hints: old, problems };
  await vault.write(keywordHintsPath, JSON.stringify(hints, null, 2) + '\n');
  return { hints, problems };
}

export interface KeywordHintDismissRequest { projectId: string; term: string; source: string; sourceEventId?: string; /** 今日（検証用）。 */ now?: Date }
export interface KeywordHintDismissResult { projectId: string; term: string; dismissalId: string; deduped: boolean }
const requestSchema = z.object({ projectId: projectIdSchema, term: keywordHintTermSchema, source: z.string().min(1).max(200), sourceEventId: z.string().min(1).max(200).optional(), now: z.date().optional() }).strict();

/**
 * 本人が「候補にしない」と選んだ語を記録し、一覧を作り直す。今の候補に無い語でも記録する（候補が先に消えていても害がなく、次から出さないため）。
 * 同じプロジェクトの同じ語（比べる形）が既にあれば記録を増やさずに受け付ける。統合済み・登録のないプロジェクトは断る。
 */
export async function dismissKeywordHint(config: HubConfig, request: KeywordHintDismissRequest): Promise<KeywordHintDismissResult> {
  const r = requestSchema.parse(request), vault = new Vault(config);
  return vault.withLock(async () => {
    const projects = await readProjects(config), project = projects.find(p => p.id === r.projectId);
    const { records } = await readKeywordHintDismissals(vault);
    const result = (id: string, deduped: boolean): KeywordHintDismissResult => ({ projectId: r.projectId, term: r.term, dismissalId: id, deduped });
    // 一覧の作り直しは記録の後の手間で、失敗しても記録は残る（次のHOMEの作成で作り直す）。依頼を失敗にすると、再試行のたびに同じ作り直しで止まるため。
    const rebuild = async () => { try { await rebuildKeywordHintsLocked(config, vault, r.now ?? new Date(), { projects }); } catch { /* HOMEの作成で作り直し、失敗はそこで示す */ } };
    if (r.sourceEventId) {
      const previous = records.find(x => x.source === r.source && x.source_event_id === r.sourceEventId);
      if (previous) {
        if (previous.project_id !== r.projectId || keywordTermKey(previous.term) !== keywordTermKey(r.term)) throw new Error('同じ受付IDで別の語が記録されています');
        await rebuild();
        return result(previous.id, true);
      }
    }
    if (!project) throw new Error('プロジェクトが見つかりません');
    // 統合済みのプロジェクトは、理由付きで断る（受付は再試行しない）。
    assertNotMerged(projects, r.projectId);
    // 統合元で記録した「候補にしない」も、統合先の記録として同じ語を比べる（候補の計算と同じ）。
    const merged = mergeTargets(projects);
    const same = records.find(x => (merged.get(x.project_id) ?? x.project_id) === r.projectId && keywordTermKey(x.term) === keywordTermKey(r.term));
    if (same) { await rebuild(); return result(same.id, true); }
    const record: KeywordHintDismissal = { schema_version: 1, id: `KHD-${ulid()}`, project_id: r.projectId, term: r.term, source: r.source, ...(r.sourceEventId ? { source_event_id: r.sourceEventId } : {}), created_at: new Date().toISOString() };
    if (!await vault.create(`${dismissalDir}/${record.id}.json`, JSON.stringify(record, null, 2) + '\n')) throw new Error('「候補にしない」の記録が競合しました');
    await rebuild();
    return result(record.id, false);
  });
}
