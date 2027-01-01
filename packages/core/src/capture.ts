import { authorships, inputAuthorship } from './authorship.js';
import { ulid } from 'ulid';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { logOperation } from './logger.js';
import { z } from 'zod';
import { FileCopyError, Vault, hash, markdown, parseMarkdown, readOncePerLock } from './storage.js';
import { readProjects, projectIdSchema, assertNotMerged, resolveProject } from './projects.js';
import { actionDoneProblem, actionSection, actionSource, actionTextSchema, assertActionMeta } from './actions.js';
import { AttachmentError, assertFileNameSafe, attachmentPath, attachmentSchema, fileNameSchema, maxFileBytes } from './attachments.js';
import { DEFAULT_MAX_BACKDATE_DAYS, HappenedOnError, calendarDateSchema, effectiveHappenedOn, happenedOnProblem, localNoon } from './happened.js';
import type { CaptureRequest, CaptureResult, HubConfig, Input } from './types.js';
import { workedItemsProblem, workedItemsSchema } from './worked-items.js';
import { aboutItemProblem, aboutItemSchema } from './about-item.js';
import { splitFromSchema } from './split-from.js';
import { calendarDate } from './day-rule.js';
export const inputIdSchema = z.string().regex(/^IN-[0-9A-HJKMNP-TV-Z]{26}$/);
const timestamp = z.string().refine(s => /T.*(?:Z|[+-]\d{2}:\d{2})$/.test(s) && Number.isFinite(Date.parse(s)), 'タイムゾーン付き日時が必要です');
export const inputSchema = z.object({ schema_version: z.literal(1), id: inputIdSchema, kind: z.enum(['memo', 'work-summary', 'action', 'correction']), corrects_input_id: inputIdSchema.optional(),
  source: z.string().min(1).max(200), source_event_id: z.string().min(1).max(1000), occurred_at: timestamp, received_at: timestamp,
  project: projectIdSchema.optional(), tool: z.string().max(100).optional(), meta: z.record(z.string().max(100), z.string().max(2000)).optional(),
  origin: z.enum(['user-note', 'ai-self-report']), authorship: z.enum(authorships).optional(), text: z.string().min(1), path: z.string(),
  reference_only: z.literal(true).optional(),
  // 本人が後から記録した出来事の日付と、実際に書いた日時。両方そろっているときだけ有効（occurred_atはその日の正午）。
  happened_on: calendarDateSchema.optional(), recorded_at: timestamp.optional(),
  // 本人が「続き」として書いたときの前のメモ（訂正を除いた元の入力のID）。メモと作業要約にだけ付く。
  continues_input_id: inputIdSchema.optional(),
  unresolved_continues_id: inputIdSchema.optional(),
  // 本人がメモに添えたファイル（Vault内の場所・名前・大きさ・SHA-256）。メモにだけ付く（attachments.ts）。
  attachment: attachmentSchema.optional(),
  // 作業したAIが作業要約に添えた、進めた次の一手（worked-items.ts）。プロジェクトを指定した作業要約にだけ付く。
  worked_items: workedItemsSchema.optional(),
  // 本人がこのメモを書くときに選んだ、次の一手・未解決の項目（about-item.ts）。メモにだけ付く。
  about_item: aboutItemSchema.optional(),
  // 1つのメモを話ごとに分けてできたメモの、元のメモと本文の範囲（memo-splits.ts）。本体だけが書き、メモにだけ付く。
  split_from: splitFromSchema.optional(),
}).strict();
export function parseInput(path: string, content: string): Input {
  const { meta, text } = parseMarkdown(content);
  const input = inputSchema.parse({ ...meta, origin: meta.origin ?? (meta.kind === 'work-summary' ? 'ai-self-report' : 'user-note'), text, path });
  if ((input.kind === 'correction') !== (input.corrects_input_id !== undefined)) throw new Error('訂正の参照と種別が一致しません');
  if ((input.happened_on === undefined) !== (input.recorded_at === undefined) || (input.happened_on !== undefined && input.kind === 'correction')) throw new Error('出来事の日付と記録日時が一致しません');
  if (input.continues_input_id !== undefined && ((input.kind !== 'memo' && input.kind !== 'work-summary') || input.continues_input_id === input.id)) throw new Error('続きの参照と種別が一致しません');
  if (input.reference_only && input.kind !== 'memo') throw new Error('資料専用で保存できるのはメモだけです');
  if (input.unresolved_continues_id && (!input.reference_only || input.continues_input_id || input.unresolved_continues_id === input.id)) throw new Error('資料の保存時に見つからなかった続き先の記録が不正です');
  if (input.attachment !== undefined && input.kind !== 'memo') throw new Error('ファイルを添えられるのはメモだけです');
  const worked = workedItemsProblem(input);
  if (worked) throw new Error(worked);
  const about = aboutItemProblem({ kind: input.kind, about: input.about_item, continues: input.continues_input_id });
  if (about) throw new Error(about);
  if (input.split_from !== undefined && (input.kind !== 'memo' || input.split_from.input_id === input.id || input.attachment !== undefined || input.about_item !== undefined || input.continues_input_id !== undefined)) throw new Error('分けたメモの参照と種別が一致しません');
  if (!path.endsWith(`_${input.id}.md`)) throw new Error('入力IDとファイル名が一致しません');
  return input;
}
/** 原文を1回だけ読み、解釈と原文のハッシュを組にして返す。Writerロックの1区間では読み直さない。 */
export async function readInputRecords(config: HubConfig): Promise<{ input: Input; rawHash: string }[]> {
  return readOncePerLock(config, 'inputs', ['00_inbox'], async () => {
    const vault = new Vault(config), result: { input: Input; rawHash: string }[] = [];
    for (const path of await vault.files('00_inbox')) {
      if (!isInputPath(path)) continue;
      // 原文1件ごとの解釈も区間内で使い回す。新しい原文を足した後の読み直しでも、既にある原文は読み直さない。
      result.push(await readOncePerLock(config, `input:${path}`, [path], async () => { const raw = (await vault.read(path))!; return { input: parseInput(path, raw), rawHash: hash(raw) }; }));
    }
    return result.sort((a,b) => Date.parse(a.input.occurred_at)-Date.parse(b.input.occurred_at) || a.input.id.localeCompare(b.input.id));
  });
}
const isInputPath = (path: string) => path.endsWith('.md') && !path.includes('.sync-conflict-');
export async function readInputs(config: HubConfig): Promise<Input[]> {
  return (await readInputRecords(config)).map(r => r.input);
}
const eventMarkerPath = /^90_system\/receipts\/events\/[0-9a-f]{64}\/[0-9a-f]{64}$/;
/**
 * イベント記録が指す入力IDの集合。Writerロック内で使う。
 * イベント記録は作るだけで書き換えないため、読んだ内容を状態ディレクトリ（Vaultの外・同期しない）に覚え、一覧にある新しい記録だけを読む。
 * 一覧から消えた記録は忘れる。覚えを読めない・書けないときは、すべて読み直すだけで結果は変わらない。
 */
async function markedInputIds(config: HubConfig, vault: Vault): Promise<Set<string>> {
  const file = join(config.statePath, 'event-markers.json'), owner = resolve(config.vaultPath);
  const paths = (await vault.files('90_system/receipts/events')).filter(p => eventMarkerPath.test(p));
  let cached: Record<string, unknown> = {};
  try {
    const saved = JSON.parse(await readFile(file, 'utf8')) as { schema_version?: unknown; vault?: unknown; entries?: unknown };
    if (saved.schema_version === 1 && saved.vault === owner && saved.entries && typeof saved.entries === 'object') cached = saved.entries as Record<string, unknown>;
  } catch { /* 覚えがなければすべて読む。 */ }
  const entries: Record<string, string> = {}; let changed = Object.keys(cached).length !== paths.length;
  for (const path of paths) {
    const known = cached[path];
    if (typeof known === 'string' && inputIdSchema.safeParse(known).success) { entries[path] = known; continue; }
    changed = true;
    const id = (await vault.read(path))?.trim();
    if (id !== undefined && inputIdSchema.safeParse(id).success) entries[path] = id;
  }
  if (changed) {
    const temp = `${file}.${process.pid}.tmp`;
    try { await writeFile(temp, JSON.stringify({ schema_version: 1, vault: owner, entries }), { mode: 0o600 }); await rename(temp, file); }
    catch { await rm(temp, { force: true }).catch(() => {}); /* 覚えられなくても、次回に読み直すだけ。 */ }
  }
  return new Set(Object.values(entries));
}
export function eventMarker(source: string, eventId: string): string { return `90_system/receipts/events/${hash(source)}/${hash(eventId)}`; }
/**
 * 続きとしてつなぐ前のメモ。訂正を指していれば元の入力へたどる。メモ・作業要約でなければ（行動・見つからない）つながない。
 */
/**
 * 続きがつなぐ前のメモ。訂正を指していれば元の入力までたどり、メモ・作業要約だけを返す。
 * 全原文は読まず、たどる原文だけを読む。見つからない・読めない原文は、つながないものとして扱う（続きの本文を失わない）。
 */
async function continuationTarget(vault: Vault, inbox: string[], id: string): Promise<Input | undefined> {
  let current: string | undefined = id;
  for (let guard = 0; current !== undefined && guard < 1000; guard++) {
    const at = current, path = inbox.find(p => p.endsWith(`_${at}.md`));
    if (path === undefined) return undefined;
    let input: Input;
    try { input = parseInput(path, (await vault.read(path))!); } catch { return undefined; }
    if (input.kind === 'memo' || input.kind === 'work-summary') return input;
    current = input.kind === 'correction' ? input.corrects_input_id : undefined;
  }
  return undefined;
}
/**
 * 添えるファイルをVaultの05_filesへ複製する。原文より先に置き、置き場所は出典と受付IDで決まるため、
 * 原文の保存前に止まっても同じ依頼の再送で同じ場所を使う（内容が同じなら置き直さない）。
 * 大きさの上限とファイル名の秘密情報らしい文字列は、再送の判定の後で確かめる（保存済みのメモの再送を、後から変えた設定で断らない）。
 */
async function copyAttachmentLocked(config: HubConfig, vault: Vault, attachment: NonNullable<CaptureRequest['attachment']>, source: string, eventId: string, month: string): Promise<NonNullable<Input['attachment']>> {
  const max = maxFileBytes(config), expected = attachment.bytes !== undefined && attachment.sha256 !== undefined ? { bytes: attachment.bytes, sha256: attachment.sha256 } : undefined;
  if (attachment.bytes !== undefined && attachment.bytes > max) throw new AttachmentError({ code: 'attachment-refused', cause: 'too-large', max_bytes: max });
  assertFileNameSafe(config, attachment.name);
  const rel = attachmentPath(source, eventId, month, attachment.name);
  try {
    const copied = await vault.copyFileIn(rel, attachment.file, { maxBytes: max, ...(expected ? { expected } : {}) });
    return { path: rel, name: attachment.name, bytes: copied.bytes, sha256: copied.sha256 };
  } catch (error) {
    if (error instanceof FileCopyError && error.code === 'too-large') throw new AttachmentError({ code: 'attachment-refused', cause: 'too-large', max_bytes: max });
    if (error instanceof FileCopyError && error.code === 'mismatch') throw new AttachmentError({ code: 'attachment-refused', cause: 'mismatch' });
    if (error instanceof FileCopyError && error.code === 'not-file') throw new Error('添えるファイルが通常のファイルではありません');
    if (error instanceof FileCopyError && error.code === 'exists') throw new Error('添えるファイルの置き場所に別の内容があります。doctorで確認してください');
    throw error;
  }
}
/** Writerロックを持つ呼び出し元から使う原文保存。同じ出典・イベントIDの再送では既存の入力を返す。 */
export async function captureLocked(config: HubConfig, vault: Vault, request: CaptureRequest): Promise<CaptureResult> {
  if (!request.text?.trim() || request.text.length > config.capture.maxInputChars) throw new Error('本文が空か文字数上限を超えています');
  // 本人が直接追加する行動は、1行の本人の言葉にする。プロジェクトを指定しない行動は「プロジェクト未定」の一覧に載る。
  if (request.kind === 'action') {
    await (await import('./work/legacy-guard.js')).assertLegacyWritable(vault);
    const text = actionTextSchema.safeParse(request.text);
    if (!text.success) throw new Error(text.error.issues[0]?.message ?? '行動の文面が不正です');
    if (request.tool !== undefined) throw new Error('行動には作業ツールを指定できません');
    assertActionMeta(request.meta);
    if (actionSection(request) === 'open' && request.project === undefined) throw new Error('問い（未解決）はプロジェクトを指定して追加してください');
    // 行動は出来事の記録ではないため、出来事の日付は付けない。
    if (request.happenedOn !== undefined) throw new Error('行動には出来事の日付を指定できません');
    const { actionTagsSchema } = await import('./take-over-records.js');
    const tags = actionTagsSchema.safeParse({ effort: request.effort, contexts: request.contexts, due: request.due, repeat: request.repeat, firmness: request.firmness });
    if (!tags.success) {
      // 形の検査の文は英語のことがあるので、日本語で書いた理由だけをそのまま示す。
      const reason = tags.error.issues[0]?.message;
      throw new Error(reason && /^[\u3040-\u30ff\u4e00-\u9fff]/.test(reason) ? reason : '手間の目安・札・期日・繰り返しのいずれかが不正です');
    }
    if (request.done) { const problem = actionDoneProblem(request); if (problem) throw new Error(problem); }
  } else if (request.effort !== undefined || request.contexts !== undefined) throw new Error('手間の目安と札は行動にだけ付けられます');
  else if (request.done) throw new Error('済んだことにできるのは行動だけです');
  else if (request.due !== undefined || request.repeat !== undefined || request.firmness !== undefined) throw new Error('期日と繰り返しは行動にだけ付けられます');
  if (request.reference !== undefined || request.referenceTitle !== undefined) {
    if (request.kind === 'action') throw new Error('行動は資料として保存できません');
    if (request.reference !== true) throw new Error('資料の名前は資料として保存するときだけ付けられます');
    // reference-marks.tsはこのファイルを読むため、循環を避けて遅延読込する。
    if ((request.kind ?? 'memo') === 'memo') {
      const { assertReferenceTextSafe } = await import('./reference-marks.js');
      assertReferenceTextSafe(config, request.text);
    }
    if (request.referenceTitle !== undefined) { const { referenceTitleSchema, assertReferenceTitleSafe } = await import('./reference-marks.js'); const title = referenceTitleSchema.safeParse(request.referenceTitle); if (!title.success) throw new Error(title.error.issues[0]?.message ?? '資料の名前が不正です'); assertReferenceTitleSafe(config, title.data); }
  }
  if (request.attachment !== undefined) {
    // ファイルを添えたメモは資料として保存する。元のファイルの場所は呼び出し側（CLI・受付）が決める。
    if ((request.kind ?? 'memo') !== 'memo') throw new Error('ファイルを添えられるのはメモだけです');
    if (request.reference !== true) throw new Error('ファイルを添えたメモは資料として保存します（referenceが必要です）');
    const name = fileNameSchema.safeParse(request.attachment.name);
    if (!name.success) throw new Error(name.error.issues[0]?.message ?? 'ファイル名が不正です');
    if (!isAbsolute(request.attachment.file)) throw new Error('添えるファイルは絶対パスで指定してください');
  }
  if (request.happenedOn !== undefined) calendarDateSchema.parse(request.happenedOn);
  if (request.continues !== undefined) {
    inputIdSchema.parse(request.continues);
    if (request.kind === 'action') throw new Error('行動には前のメモを指定できません');
  }
  if (request.workedItems !== undefined) {
    const parsed = workedItemsSchema.safeParse(request.workedItems);
    if (!parsed.success) throw new Error('進めた項目（キー・状態・引用）の形が不正です');
    const problem = workedItemsProblem({ kind: request.kind ?? 'memo', project: request.project, text: request.text, worked_items: parsed.data });
    if (problem) throw new Error(problem);
  }
  if (request.aboutItem !== undefined) {
    if (!/^[a-f0-9]{64}$/.test(request.aboutItem)) throw new Error('項目キーの形が不正です');
    const problem = aboutItemProblem({ kind: request.kind ?? 'memo', about: request.aboutItem, continues: request.continues });
    if (problem) throw new Error(problem);
  }
  const happenedOn = effectiveHappenedOn(request.happenedOn, request.occurredAt, config);
  const meta = inputSchema.omit({ text: true, path: true }).parse({ schema_version: 1, id: `IN-${ulid()}`,
    source: request.source, source_event_id: request.sourceEventId ?? ulid(), occurred_at: happenedOn !== undefined ? localNoon(happenedOn, config.timezone) : request.occurredAt,
    received_at: request.receivedAt ?? new Date().toISOString(), kind: request.kind ?? 'memo', project: request.project,
    tool: request.tool, meta: request.meta, origin: request.kind === 'work-summary' ? 'ai-self-report' : 'user-note',
    // 原文と資料棚の印の書き込みの間で止まっても、モデルに送らない。
    ...(request.reference && (request.kind ?? 'memo') === 'memo' ? { reference_only: true } : {}),
    ...(happenedOn !== undefined ? { happened_on: happenedOn, recorded_at: request.occurredAt } : {}),
    ...(request.workedItems !== undefined ? { worked_items: request.workedItems } : {}) });
  if (meta.kind === 'memo' || meta.kind === 'work-summary') meta.authorship = inputAuthorship(meta);
  {
    const marker = eventMarker(meta.source, meta.source_event_id), existing = await vault.read(marker);
    // 同じイベントを別の用途で再送しても、資料の印や調べものを後付けしない。旧版の原文は同時に残った印で確かめる。
    const checkPurpose = async (found: Input) => {
      if (found.kind !== 'memo' && !meta.reference_only) return;
      const { readReferenceMarks } = await import('./reference-marks.js');
      const mark = (await readReferenceMarks(vault)).records.find(r => r.input_id === found.id && r.source === found.source && r.source_event_id === found.source_event_id);
      if (!found.reference_only && mark?.action !== 'add' && !meta.reference_only) return;
      // 初回につないだときだけ訂正元までたどる。後から前のメモが届いても、保存時の判断を変えない。
      let project = meta.project;
      if (found.continues_input_id) {
        const previous = request.continues && await continuationTarget(vault, inbox, request.continues);
        if (!previous || found.continues_input_id !== previous.id) throw new Error('event-conflict');
        if (found.project !== undefined) project ??= previous.project;
      } else if (found.unresolved_continues_id !== request.continues) throw new Error('event-conflict');
      if (!(meta.reference_only && (found.reference_only || mark?.action === 'add') && found.text === request.text &&
          found.project === project &&
          found.tool === meta.tool && (!mark || mark.title === (request.referenceTitle ?? null)))) throw new Error('event-conflict');
    };
    // 再送の判定は、先にイベント記録を見て、対応する原文と資料の続き先だけを読む。
    const inbox = (await vault.files('00_inbox')).filter(isInputPath);
    if (existing !== undefined) {
      const id = existing.trim(), path = inputIdSchema.safeParse(id).success ? inbox.find(p => p.endsWith(`_${id}.md`)) : undefined;
      const found = path === undefined ? undefined : parseInput(path, (await vault.read(path))!);
      if (!found || found.source !== meta.source || found.source_event_id !== meta.source_event_id) throw new Error('イベント記録と原文が一致しません。doctorで確認してください');
      await checkPurpose(found);
      return { inputId: found.id, deduped: true, path: found.path, receivedAt: found.received_at };
    }
    // イベント記録がないとき、このイベントの原文がありうるのは、イベント記録が指していない原文（原文の保存後・記録の作成前に停止した場合など）だけ。
    // イベント記録（小さな1行）が指す入力IDの集合と、原文のファイル名の入力IDの集合を比べ、指されていない原文だけを読んで再送で記録を回復する。
    // 件数だけで比べると、無関係なファイルや原文のないイベント記録（途中の状態からの復元など）で数が合い、見落とす。
    const marked = await markedInputIds(config, vault);
    const unmarked = inbox.filter(p => !marked.has(p.slice(p.lastIndexOf('_') + 1, -'.md'.length)));
    const inputs: Input[] = [];
    for (const path of unmarked) inputs.push(parseInput(path, (await vault.read(path))!));
    const matching = inputs.filter(x => x.source === meta.source && x.source_event_id === meta.source_event_id);
    if (matching.length > 1) throw new Error('イベントが重複しています。doctorで確認してください');
    if (matching.length) {
      const found = matching[0];
      await vault.create(marker, `${found.id}\n`);
      await checkPurpose(found);
      return { inputId: found.id, deduped: true, path: found.path, receivedAt: found.received_at };
    }
    // 出来事の日付は、記録した日より後と、上限より古いものを理由付きで拒否する。記録した日と同じなら指定がないのと同じに扱う。
    // 再送の判定の後で確かめ、保存済みの原文の再送を、後から変えた設定で拒否しない。
    if (request.happenedOn !== undefined) {
      const maxDays = config.capture.maxBackdateDays ?? DEFAULT_MAX_BACKDATE_DAYS, cause = happenedOnProblem(request.happenedOn, request.occurredAt, config, maxDays);
      if (cause) throw new HappenedOnError({ code: 'happened-on-invalid', cause, max_days: maxDays });
    }
    // 続きは前のメモ（訂正を指していれば、その元の入力）につなぐ。前のメモが見つからない・行動のときは、つながない普通のメモとして保存する（本文を失わない）。
    // 本人がプロジェクトを選ばなかった続きは、前のメモで本人が指定したプロジェクトをそのまま引き継ぐ。
    // 統合済みのプロジェクトでも統合先に置き換えずに記録し、読むときに統合先へ読み替える（統合を戻せば、前のメモと一緒に元のプロジェクトへ戻る）。
    const continues = request.continues === undefined ? undefined : await continuationTarget(vault, inbox, request.continues);
    let project = request.project;
    if (continues !== undefined) {
      meta.continues_input_id = continues.id;
      if (project === undefined && continues.project !== undefined && (await readProjects(config)).some(p => p.id === continues.project)) project = meta.project = continues.project;
    } else if (meta.reference_only && request.continues) meta.unresolved_continues_id = request.continues;
    if (project && !(await readProjects(config)).some(p => p.id === project)) throw new Error('指定プロジェクトがありません。先にproject addを実行してください');
    // 統合済みのプロジェクトのNOWは統合先にあるため、行動は統合先へ追加してもらう（完了報告・期日の依頼と同じ）。
    if (meta.kind === 'action' && request.project) assertNotMerged(await readProjects(config), request.project);
    // 項目についてのメモは、選んだ項目を今の項目一覧で確かめて残す。見当たらない（片付いて外れた・まだ同期されていない）ときは、ふつうのメモとして保存する。
    if (request.aboutItem !== undefined) {
      // item-notes.tsは項目の記録を通してこのファイルを読むため、循環を避けて遅延読込する。
      const { resolveAboutItemLocked } = await import('./item-notes.js'), about = await resolveAboutItemLocked(vault, await readProjects(config), project, request.aboutItem, () => readInputs(config));
      if (about) meta.about_item = about;
    }
    const date = calendarDate(meta.occurred_at, config.timezone);
    const path = `00_inbox/${date}_${meta.id}.md`;
    if (request.attachment !== undefined) meta.attachment = await copyAttachmentLocked(config, vault, request.attachment, meta.source, meta.source_event_id, date.slice(0, 7));
    if (!await vault.create(path, markdown(meta, request.text))) throw new Error('入力IDが競合しました。再送してください');
    if (!await vault.create(marker, `${meta.id}\n`)) throw new Error('イベント記録が競合しました。再送してください');
    return { inputId: meta.id, deduped: false, path, receivedAt: meta.received_at };
  }
}
/**
 * 原文を保存し、一緒に行う反映（資料の記録、行動のNOW・プロジェクト未定の一覧への反映と、元の行の記録の引き継ぎ）まで行う。
 * Writerロックを持つ呼び出し元から使う（capture、プロジェクトの作成に添えた最初の次の一手）。
 */
/** メモから頼んだ依頼の頼んだ時刻。書いた時刻と本体が受け取った時刻の遅い方。再送で回復するときは今の時刻も比べる（記録した直後に待ちが終わらないように）。 */
function memoResearchAskedAt(occurredAt: string, saved: CaptureResult): string {
  const times = [occurredAt, saved.receivedAt, ...(saved.deduped ? [new Date().toISOString()] : [])];
  return times.reduce((latest, time) => Date.parse(time) > Date.parse(latest) ? time : latest);
}
export async function captureAndReflectLocked(config: HubConfig, vault: Vault, request: CaptureRequest): Promise<CaptureResult> {
  // 本人が追加した行動を指す行動（別の置き場へ移す依頼）は、元の行動を確かめてから保存する。
  const movedKey = request.kind === 'action' ? await (await import('./take-over-records.js')).movedActionSourceLocked(config, vault, request) : undefined;
  // 済んだことにする提案は、今の一覧に残っているかを確かめてから保存する（ほかの端末で引き取った・断った提案を、二重に完了と数えない）。
  if (request.kind === 'action' && request.done) await (await import('./take-over-records.js')).assertDoneProposalLocked(config, vault, request);
  if (request.research !== undefined && (request.kind ?? 'memo') !== 'memo') throw new Error('調べものを頼めるのはメモだけです');
  if (request.research === true && request.reference === true) throw new Error('資料として保存するメモは、調べものの依頼にできません');
  const saved = await captureLocked(config, vault, request);
  // 資料として保存したメモは、資料の記録を一緒に書く（資料棚はcycleが作り直す）。再送では同じ受付IDの記録があれば書かない。
  if (request.reference === true) {
    const { writeReferenceMarkLocked } = await import('./reference-marks.js');
    await writeReferenceMarkLocked(vault, { inputId: saved.inputId, action: 'add', title: request.referenceTitle ?? null, source: request.source, sourceEventId: request.sourceEventId ?? `capture:${saved.inputId}`, decidedAt: request.occurredAt });
  }
  // 項目についてのメモは、モデルの整理を待たずに項目の一覧（件数・最後の日）へ載せる。再送では作り直しだけを行う。
  if (request.aboutItem !== undefined) {
    const inputs = await readInputs(config), about = inputs.find(i => i.id === saved.inputId)?.about_item;
    if (about?.project_id === '_unassigned') {
      const { rebuildUnassignedLocked } = await import('./unassigned-actions.js');
      await rebuildUnassignedLocked(config, vault);
    } else if (about) {
      const { rebuildNowLocked, readReceipts } = await import('./views.js');
      const projects = await readProjects(config), target = resolveProject(projects, about.project_id);
      if (projects.some(p => p.id === target)) await rebuildNowLocked(vault, config, target, inputs, await readReceipts(config));
    }
  }
  // 行動はモデルの整理を待たずにNOWへ載せる。保存の後、NOWの再生成前に停止しても、同じイベントの再送で再生成だけを行う。
  if (request.kind === 'action') {
    // NOWの再生成はviews.tsに依存するため、循環を避けて遅延読込する。
    const { rebuildNowLocked, rebuildNowsForInputLocked, readReceipts } = await import('./views.js');
    // 再送のときにプロジェクトが統合済みになっていれば、行動が載る統合先のNOWを作り直す。プロジェクト未定の行動はどのNOWにも載らない。
    const projects = await readProjects(config), target = request.project ? resolveProject(projects, request.project) : undefined, inputs = await readInputs(config), receipts = await readReceipts(config);
    // AIの読み取りを行動にしたときは、元の行が載っているほかのプロジェクトのNOWと、プロジェクト未定の一覧からも外す。
    const from = actionSource({ kind: 'action', meta: request.meta });
    // 元の行に効いていた期日・手間の目安は、元の行が一覧から外れる前に行動の記録へ写す（再送では写した記録があれば何もしない）。
    // 同じ出典・受付IDで別の入力が保存済みだった（受付IDの使い回し）ときは、その入力に記録を付けない。
    const found = inputs.find(i => i.id === saved.inputId);
    const action = found && found.kind === 'action' && (!saved.deduped || (found.text.trim() === request.text.trim() && found.project === request.project)) ? found : undefined;
    const fromKey = movedKey ?? from?.key;
    if (fromKey && action) {
      const { carryTakenOverRecordsLocked } = await import('./take-over-records.js');
      await carryTakenOverRecordsLocked(config, vault, { inputId: action.id, scope: target, section: actionSection(action), text: action.text, fromKey, source: action.source });
    }
    // 追加と一緒に付けた手間の目安・札・期日と繰り返しは、行動の記録として書く（元の行から写した記録より後に書くので、こちらが効く）。
    if (action && (request.effort !== undefined || request.contexts !== undefined || request.due !== undefined)) {
      const { writeActionTagsLocked } = await import('./take-over-records.js');
      await writeActionTagsLocked(vault, { inputId: action.id, scope: target, section: actionSection(action), text: action.text, source: action.source, from: from ? { ...from, ...(fromKey ? { key: fromKey } : {}) } : undefined, effort: request.effort, contexts: request.contexts, due: request.due, repeat: request.repeat, firmness: request.firmness });
    }
    // もう済んでいた提案は、行動の完了の記録も、一覧を作り直す前に書く。
    // 同じ受付IDで、別の行から追加した行動が保存済みだったとき（受付IDの使い回し）は、その行動を完了にしない。
    const recorded = action && actionSource(action);
    if (action && request.done && recorded?.input_id === from?.input_id && recorded?.text === from?.text) await (await import('./take-over-records.js')).writeActionDoneLocked(vault, { inputId: action.id, scope: target, text: action.text, source: action.source });
    if (from) await rebuildNowsForInputLocked(vault, config, projects.map(p => p.id), from.input_id, target, inputs, receipts);
    else if (target) await rebuildNowLocked(vault, config, target, inputs, receipts);
    if (!target || from) {
      const { rebuildUnassignedLocked } = await import('./unassigned-actions.js');
      await rebuildUnassignedLocked(config, vault);
    }
  }
  // 最初に「調べて:」などの印を付けたメモ（または本人が調べると選んだメモ）は、調べてまとめるの依頼にもする。調べるのはcycle。
  // 依頼の受付IDはメモの入力IDなので、再送では同じ依頼を返す。頼んだ時刻は、書いた時刻と本体が受け取った時刻の遅い方にする
  // （同期が遅れて届いたメモでも、取り消す間の15分を受け取ってから数える。再送で回復するときは、依頼を記録した今から数える）。再送で新しく依頼にするのは、保存の直後に止まった場合の回復（受け取ってから1時間以内）だけにする
  // （無効の間やこの機能の前に保存したメモを、後の再送で調べない）。依頼を記録できなくても、メモの保存は失敗にしない。
  if ((request.kind ?? 'memo') === 'memo' && request.research !== false && (!saved.deduped || Date.now() - Date.parse(saved.receivedAt) < MEMO_RESEARCH_RECOVERY_MS)) {
    const { memoResearchRequest, requestMemoResearchLocked } = await import('./research-memo.js');
    if (memoResearchRequest(config, { text: request.text, ...(request.research !== undefined ? { research: request.research } : {}), ...(request.reference !== undefined ? { reference: request.reference } : {}), ...(request.tool !== undefined ? { tool: request.tool } : {}), ...(request.meta ? { meta: request.meta } : {}), source: request.source }) !== undefined) {
      try {
        const memo = parseInput(saved.path, (await vault.read(saved.path))!);
        if (memo.kind === 'memo' && memo.id === saved.inputId) await requestMemoResearchLocked(config, vault, { inputId: memo.id, text: memo.text, ...(memo.project !== undefined ? { project: memo.project } : {}), occurredAt: memoResearchAskedAt(request.occurredAt, saved), ...(request.research !== undefined ? { research: request.research } : {}), ...(request.reference !== undefined ? { reference: request.reference } : {}), ...(memo.tool !== undefined ? { tool: memo.tool } : {}), ...(memo.meta ? { meta: memo.meta } : {}), source: memo.source });
      } catch (error) {
        process.stderr.write(`警告: メモは保存しましたが、調べものの依頼を記録できませんでした（${error instanceof Error ? error.message : String(error)}）。\n`);
      }
    }
  }
  return saved;
}
/** 再送で、メモからの調べものの依頼を新しく記録してよい時間（保存の直後に止まった場合の回復）。 */
const MEMO_RESEARCH_RECOVERY_MS = 60 * 60 * 1000;
export async function capture(config: HubConfig, request: CaptureRequest): Promise<CaptureResult> {
  const vault = new Vault(config);
  const started = Date.now();
  const result = await vault.withLock(() => captureAndReflectLocked(config, vault, request));
  if (!await logOperation(config, { op: 'capture', input_id: result.inputId, ms: Date.now() - started, counts: { deduped: Number(result.deduped) } })) process.stderr.write('警告: 運用ログを書き込めませんでした。原文は保存済みです。\n');
  return result;
}
