import { actionSource, sourceRef } from './actions.js';
import type { CorrectionChain } from './corrections.js';
import { UNASSIGNED_SCOPE, itemKey, itemMergeTargets, readNowItems, type ItemSection } from './item-resolutions.js';
import { memoSplitDir, memoSplitState, readMemoSplits, splitSuccessors, type MemoSplitState } from './memo-splits.js';
import type { ExclusionOverlays } from './item-rereads.js';
import { hash, readOncePerLock, type Vault } from './storage.js';
import type { Input, OrganizeResult, Receipt } from './types.js';

/**
 * 話ごとに分けたメモの、項目の印（期日・完了・連絡待ちなど）の引き継ぎ。記録のファイルは書き換えず、読むときに読み替える。
 * - 分けている間は、元のメモの項目の記録を、同じ文の項目ができた分けたメモの項目の記録として読む。
 * - 分けるのをやめたら、分けたメモの項目の記録を、同じ文の項目がある元のメモ（また分けていれば、今の分けたメモ）の項目の記録として読む。
 * 同じ文の項目がなければ読み替えない（元の項目は一覧に出ないので、その記録は効かない）。
 * 「やることに確定」した行の記録は、引き取った行動が元の行をたどって使うので読み替えない。
 */
type ItemRecordRef = { project_id: string; item_key: string; section: ItemSection; input_id: string; text: string; /** 誤りとして外した理由（解決の記録だけ）。 */ reason?: string };
/** メモの項目の文と、載るプロジェクト。 */
interface MemoItems { texts: Record<ItemSection, Set<string>>; scopes: string[]; /** 本人が指定したプロジェクト。 */ owner?: string }

/** 整理の結果にある、欄ごとの項目の文。NOWとプロジェクト未定の一覧が行にする文を集める（多めに数えても、一覧にない項目の記録は効かない）。 */
function addTexts(texts: MemoItems['texts'], result: Pick<OrganizeResult, 'extracted' | 'summary' | 'next_action_suggestions'>): void {
  const { current, next, open } = result.extracted;
  for (const text of [...next.map(i => i.text), result.summary, ...result.next_action_suggestions]) texts.next.add(text);
  for (const text of [...[...current, ...next, ...open].map(i => i.text), result.summary]) texts.open.add(text);
}

/** 原文から、つながりを知るのに要る分だけを読んだもの。原文は書き換えないので、同じプロセスの中では読み直さない（外から読むたびに全原文を解釈しないため）。 */
interface InboxLink { id: string; /** 訂正する入力。 */ corrects?: string; /** 引き取った行（行動だけ）。 */ taken?: string }
const inboxLinks = new Map<string, Map<string, InboxLink>>();
async function readInboxLinks(vault: Vault): Promise<{ paths: Map<string, string>; links: InboxLink[] }> {
  const { parseInput } = await import('./capture.js'), key = vault.config.vaultPath, before = inboxLinks.get(key), known = new Map<string, InboxLink>(), paths = new Map<string, string>();
  for (const path of await vault.files('00_inbox')) {
    const id = /_(IN-[0-9A-HJKMNP-TV-Z]{26})\.md$/.exec(path)?.[1];
    if (!id) continue;
    paths.set(id, path);
    let link = before?.get(path);
    if (!link) {
      const raw = await vault.read(path), head = raw === undefined ? undefined : /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(raw)?.[1];
      if (raw === undefined || head === undefined) continue;
      link = { id };
      if (/^corrects_input_id:|action_from_input/m.test(head)) { const input = parseInput(path, raw), from = actionSource(input); link = { id, ...(input.corrects_input_id !== undefined ? { corrects: input.corrects_input_id } : {}), ...(from ? { taken: sourceRef(from.input_id, from.text) } : {}) }; }
    }
    known.set(path, link);
  }
  inboxLinks.set(key, known);
  return { paths, links: [...known.values()] };
}

/** 分けたことのあるメモ（元のメモと、分けたメモすべて）の今の項目。NOWと同じく、訂正・再関連付け・本人の外す記録・読み直しを反映して読む。 */
async function readMemoItems(vault: Vault, ids: readonly string[]): Promise<{ items: Map<string, MemoItems>; taken: Set<string> }> {
  // これらのファイルは項目の記録を通してこのファイルを読むため、循環を避けて遅延読込する。
  const [{ parseInput }, { receiptSchema }, { effectiveFromChains }, { applyAssociations }, { readExclusionOverlays }, { associatedProjects }] = await Promise.all([import('./capture.js'), import('./views.js'), import('./effective-inputs.js'), import('./associations.js'), import('./item-rereads.js'), import('./views.js')]);
  const { paths, links } = await readInboxLinks(vault), corrected = new Map(links.flatMap(l => l.corrects !== undefined ? [[l.corrects, l.id] as const] : []));
  const receipts: Receipt[] = [], chains: CorrectionChain[] = [];
  for (const id of ids) {
    const chain: { input: Input; rawHash: string }[] = [], seen = new Set<string>();
    for (let at: string | undefined = id; at !== undefined && !seen.has(at); at = corrected.get(at)) {
      seen.add(at);
      const path = paths.get(at), raw = path === undefined ? undefined : await vault.read(path);
      if (path === undefined || raw === undefined) break;
      chain.push({ input: parseInput(path, raw), rawHash: hash(raw) });
      // 整理を確定する途中のNOWは、処理記録より先に書かれる。確定を待つ結果（journal）も読み、その回のNOWから印が効くようにする。
      const saved = await vault.read(`90_system/receipts/${at}.json`);
      let receipt = saved === undefined ? undefined : receiptSchema.parse(JSON.parse(saved));
      if (receipt?.status !== 'organized') { const pending = await vault.read(`90_system/receipts/pending/${at}.json`); if (pending !== undefined) try { receipt = receiptSchema.parse(JSON.parse(pending)); } catch { /* 壊れたjournalは整理が止めて示す。 */ } }
      if (receipt) receipts.push(receipt);
    }
    const root = chain[0]?.input;
    if (root) chains.push({ root, revisions: chain.slice(1).map(c => c.input), latest: chain.at(-1)!.input, evidenceHash: hash(chain.map(c => `${c.input.id}:${c.rawHash}`).join('\n')) });
  }
  // 外す記録は、読み替える前のものを使う（読み替えにはこの結果が要るため）。読み直しで読み替わる文は、外す記録と照らさずに足しておく。
  // 外す記録が壊れていれば、外す前の読み方で続ける（壊れた記録はNOWの作り直しとdoctorが示す）。
  const overlays = await readExclusionOverlays(vault, { raw: true }).catch((): ExclusionOverlays => ({ exclusions: [], wrongProjects: new Map(), rereads: new Map(), problems: [] })), items = new Map<string, MemoItems>();
  for (const unit of await applyAssociations(vault.config, effectiveFromChains(chains, receipts), undefined, overlays)) {
    if (!unit.receipt?.result) continue;
    const texts = { next: new Set<string>(), open: new Set<string>() }, reread = overlays.rereads.get(unit.chain.root.id);
    addTexts(texts, unit.receipt.result);
    if (reread?.result) addTexts(texts, reread.result);
    items.set(unit.chain.root.id, { texts, scopes: associatedProjects(unit.chain.root, unit.receipt, vault.config), ...(unit.chain.root.project !== undefined ? { owner: unit.chain.root.project } : {}) });
  }
  return { items, taken: new Set(links.flatMap(l => l.taken !== undefined ? [l.taken] : [])) };
}

/** 分け方の記録から、項目の記録の読み替えを作る。読み替える記録がなければundefined（原文を読まずに済ませる）。 */
export async function splitRetargeter(vault: Vault, refs: readonly { input_id: string }[]): Promise<(<T extends ItemRecordRef>(record: T) => T) | undefined> {
  const { records } = await readMemoSplits(vault);
  if (!records.length) return undefined;
  const state: MemoSplitState = memoSplitState(records);
  if (!refs.some(r => state.splits.has(r.input_id) || state.withdrawn.has(r.input_id))) return undefined;
  const ids = [...new Set([...state.splits.keys(), ...state.withdrawn.values(), ...state.parts.keys(), ...state.withdrawn.keys()])];
  const { items, taken } = await readOncePerLock(vault.config, 'memo-split-items', [memoSplitDir, '00_inbox', '90_system/receipts', '90_system/associations', '90_system/item-resolutions', '90_system/item-rereads', '90_system/reference-marks', '10_projects'], () => readMemoItems(vault, ids));
  const merged = await itemMergeTargets(vault), home = (id: string) => merged.get(id) ?? id;
  return record => {
    const targets = splitSuccessors(state, record.input_id);
    if (!targets.length || taken.has(sourceRef(record.input_id, record.text))) return record;
    const from = home(record.project_id), listed = items.get(record.input_id)?.scopes ?? [];
    for (const id of targets) {
      const found = items.get(id);
      if (!found?.texts[record.section].has(record.text)) continue;
      const same = found.scopes.includes(from) || (from === UNASSIGNED_SCOPE && !found.scopes.length), scope = same ? record.project_id : found.scopes[0] ?? UNASSIGNED_SCOPE;
      // 載るプロジェクトが変わるとき: 「別のプロジェクトの話」は元のプロジェクトだけの判断なので移さない。元のメモの項目が移る先のプロジェクトにも
      // 載っていたなら、そちらの項目に付いた（付かなかった）印を使い、ほかのプロジェクトの項目の印で上書きしない。
      if (!same && (record.reason === 'wrong-project' || listed.includes(scope))) continue;
      // 分けるときに本人がそのプロジェクトを選び直したなら、前の「別のプロジェクトの話」は効かせない。
      if (record.reason === 'wrong-project' && found.owner !== undefined && home(found.owner) === from) continue;
      return { ...record, project_id: scope, input_id: id, item_key: itemKey(scope, record.section, id, record.text) };
    }
    return record;
  };
}

/** 分けたメモ・元のメモの項目を「先に済ませること」に挙げている項目があるプロジェクト。先の項目の置き場とキーが変わるので、分け方が変わったときに一緒に作り直す。 */
export async function projectsWaitingOn(vault: Vault, projectIds: readonly string[], inputIds: ReadonlySet<string>): Promise<string[]> {
  const found: string[] = [];
  for (const id of projectIds) try { if ((await readNowItems(vault, id))?.items.some(i => i.after?.items.some(a => inputIds.has(a.input_id)))) found.push(id); } catch { /* 読めない一覧はHOMEとdoctorで示す。 */ }
  return found;
}
