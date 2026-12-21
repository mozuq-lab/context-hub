import { z } from 'zod';
import { Vault } from './storage.js';
import { readEffectiveInputs, type EffectiveInput } from './effective-inputs.js';
import { redactText, secretSettings, type SecretSettings } from './secrets.js';
import type { HubConfig } from './types.js';

/**
 * メモに本人が書いた #タグ。モデルを使わず、Obsidianと同じ書き方の #タグ を本文からコードで拾い、タグから記録を引けるようにする。
 * タグはプロジェクトの結び付け・NOW・整理の結果を変えない（記録を引く手がかりにだけ使う）。
 *
 * 拾う規則（アプリの lib/core/tags.dart と同じ。両方を変えるときは test/fixtures の例も直す）:
 * - 本文をNFKCにそろえてから探す（全角の＃・英数字も拾う）。
 * - 行頭か空白の直後の # に続く、文字・数字・結合文字・_・-・/ の並び。数字・_・-・/ だけの並び（#1、#2026 など）は拾わない。
 * - 見出し（# の後に空白）、## のように # が続くもの、コードブロック（``` と ~~~）・インラインコード・URLの中は拾わない。
 * - 前後の / は除き、// は / にそろえる。{@link TAG_MAX_CHARS} 文字を超えるものは拾わない。
 * - 比べるときはさらに小文字にそろえる（{@link tagKey}）。#仕事/会議 は #仕事 で引いたときにも含める（{@link tagMatches}）。
 *   一覧（tags.json）の件数は、そのタグをそのまま書いた記録の数（#仕事 の件数に #仕事/会議 だけの記録は入らない）。
 * - NFKCの結果は実行環境のUnicodeの版に依る（Dartはパッケージの表を使う）。両方で同じになる例を試験データに置く。
 */
export const tagIndexPath = '90_system/tags.json';
/** 1つのタグの最大の文字数。 */
export const TAG_MAX_CHARS = 50;
/**
 * タグの一覧に載せるタグの数（最後に使った日の新しい順）。一覧には記録のIDを載せない（アプリは読み込んだ記録の本文から同じ規則で拾って絞り込み、
 * すべての記録から引くのは ctx find --tag で行う）。アプリが1ファイルを読める大きさ（1MB）に十分収まるようにする。
 */
export const TAGS_MAX = 500;

const FENCE = /^(?: {0,3})(`{3,}|~{3,})/;
const TAG_CHAR = /[\p{L}\p{N}\p{M}_\-/]/u;
const TAG = /(^|\s)#([\p{L}\p{N}\p{M}_\-/]+)/gu;

/** インラインコード・URLの置き換え先。タグに使わず空白でもない文字にし、置き換えた直後の # を拾わない。 */
const HIDDEN = '\uFFFC';
/** NFKCで # になる文字（＃・﹟）。どれもなければタグはないので、そろえる前に飛ばす。 */
const HASHES = /[#＃﹟]/;

/** コードブロックの行を空にし、インラインコード・URLを{@link HIDDEN}に置き換える（位置はずれてよい）。 */
export function visibleText(text: string): string {
  const lines = text.split(/\r?\n/), result: string[] = [];
  let fence: string | undefined;
  for (const line of lines) {
    const m = FENCE.exec(line);
    if (fence !== undefined) {
      // 開いたときと同じ文字で、同じ長さ以上の並びだけで閉じる。
      if (m && m[1]![0] === fence[0] && m[1]!.length >= fence.length && line.trim() === m[1]) fence = undefined;
      result.push('');
      continue;
    }
    // バッククォートのフェンスは、後ろの説明（info）にバッククォートがあればフェンスにしない（```js``` のような行内のコード。CommonMarkと同じ）。
    if (m && !(m[1]![0] === '`' && line.slice(m[0].length).includes('`'))) { fence = m[1]!; result.push(''); continue; }
    result.push(line.replace(/`+[^`]*`+/g, HIDDEN).replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, HIDDEN));
  }
  return result.join('\n');
}

/** 拾ったタグの表記をそろえる（前後の / を除き、// を / に）。タグにならなければundefined。 */
function cleanTag(raw: string): string | undefined {
  const tag = raw.replace(/\/{2,}/g, '/').replace(/^\/+|\/+$/g, '');
  if (!tag || Array.from(tag).length > TAG_MAX_CHARS) return undefined;
  // 文字を含まない並び（#1、#2026、#--、結合文字だけの #️⃣）はタグにしない。
  if (!/\p{L}/u.test(tag)) return undefined;
  return tag;
}

/** 本文から #タグ を、出てきた順に拾う（同じタグは最初の書き方を1つだけ。# は付けない）。 */
export function extractTags(text: string): string[] {
  if (!HASHES.test(text)) return [];
  const visible = visibleText(text.normalize('NFKC')), seen = new Set<string>(), result: string[] = [];
  for (const m of visible.matchAll(TAG)) {
    const tag = cleanTag(m[2]!);
    if (!tag) continue;
    const key = tagKey(tag);
    if (seen.has(key)) continue;
    seen.add(key); result.push(tag);
  }
  return result;
}

/**
 * 比べるためのタグの形（NFKCと小文字。# は付けない）。アプリ（Dart）の小文字化と同じ結果になるよう、言語設定に依らない toLowerCase を使い、
 * 違いの出る2つ（İ は i に、語末のシグマ ς は σ に）をそろえる。
 */
export const tagKey = (tag: string): string => tag.normalize('NFKC').replace(/İ/g, 'i').toLowerCase().replace(/ς/g, 'σ');

/**
 * 本人が入力したタグ（# は付けても付けなくてもよい）を、比べる形にする。タグにならない文字を含むときは例外。
 */
export function parseTagQuery(value: string): string {
  const trimmed = value.normalize('NFKC').trim().replace(/^#/, '');
  if (!trimmed || !Array.from(trimmed).every(c => TAG_CHAR.test(c))) throw new Error('タグは # に続く文字・数字・_・-・/ で指定してください（空白は含められません）');
  const tag = cleanTag(trimmed);
  if (!tag) throw new Error(`タグは文字を含む${TAG_MAX_CHARS}文字以内で指定してください`);
  return tagKey(tag);
}

/** タグ（{@link tagKey}の形）が、引いたタグ（同じ形）か、その下の入れ子（#仕事 に対する #仕事/会議）に当たるか。 */
export const tagMatches = (key: string, query: string): boolean => key === query || key.startsWith(`${query}/`);

const date = z.string().datetime({ offset: true });
const tagRowSchema = z.object({
  /** 書き方（# は付けない）。同じタグの書き方が記録ごとに違うときは、記録を読んだ順（入力の順）で最初に出てきたもの。 */
  tag: z.string().min(1),
  /** 比べる形（{@link tagKey}）。 */
  key: z.string().min(1),
  /** このタグを本文に含む記録（元のメモ・作業要約。訂正があれば最新の訂正の本文で判定）の数。 */
  count: z.number().int().positive(),
  /** 最後に使った記録の日時（出来事の日付で書いたメモはその日）。 */
  last_at: date,
}).strict();
export const tagIndexSchema = z.object({
  schema_version: z.literal(1), generated_at: date,
  /** タグを1つ以上含む記録の数。 */
  records: z.number().int().nonnegative(),
  /** 一覧に載せなかったタグの数（{@link TAGS_MAX}を超えた分）。 */
  omitted: z.number().int().nonnegative(),
  /** 最後に使った日の新しい順。 */
  tags: z.array(tagRowSchema).max(TAGS_MAX),
}).strict();
export type TagIndex = z.infer<typeof tagIndexSchema>;
export type TagRow = z.infer<typeof tagRowSchema>;

/**
 * 元のメモ・作業要約1件のタグ。訂正があれば最新の訂正の本文で、秘密情報らしい文字列を伏せた本文から拾う（タグに秘密の値が入っても一覧や検索に出さない）。
 * 本人が足した行動はタグを拾わない（空）。
 */
export function recordTags(settings: SecretSettings, unit: EffectiveInput): string[] {
  const { chain } = unit;
  if (chain.root.kind !== 'memo' && chain.root.kind !== 'work-summary') return [];
  return extractTags(redactText(chain.latest.text, settings).text);
}

/**
 * タグの一覧を組み立てる（書き込まない）。メモと作業要約だけを数え、本人が足した行動・訂正そのものは数えない（訂正は元のメモの本文として読む）。
 * 秘密情報らしい文字列を伏せた本文から拾う（タグに秘密の値が入っても一覧には載せない）。
 */
export function buildTagIndex(config: HubConfig, units: EffectiveInput[], now = new Date()): TagIndex {
  const settings = secretSettings(config), rows = new Map<string, { tag: string; ids: { id: string; at: string }[] }>();
  let records = 0;
  for (const unit of units) {
    const root = unit.chain.root, tags = recordTags(settings, unit);
    if (!tags.length) continue;
    records++;
    for (const tag of tags) {
      const key = tagKey(tag), row = rows.get(key) ?? { tag, ids: [] };
      row.ids.push({ id: root.id, at: root.occurred_at });
      rows.set(key, row);
    }
  }
  const time = (at: string) => Date.parse(at) || 0;
  const sorted = [...rows].map(([key, row]) => {
    const ids = row.ids.sort((a, b) => time(b.at) - time(a.at) || b.id.localeCompare(a.id));
    return { tag: row.tag, key, count: ids.length, last_at: new Date(time(ids[0]!.at)).toISOString() };
  }).sort((a, b) => time(b.last_at) - time(a.last_at) || b.count - a.count || a.key.localeCompare(b.key));
  return { schema_version: 1, generated_at: now.toISOString(), records, omitted: Math.max(0, sorted.length - TAGS_MAX), tags: sorted.slice(0, TAGS_MAX) };
}

/** 書いてあるタグの一覧を読む。ない・読めないときはundefined。 */
export async function readTagIndex(vault: Vault): Promise<TagIndex | undefined> {
  const raw = await vault.read(tagIndexPath);
  if (raw === undefined) return undefined;
  try { return tagIndexSchema.parse(JSON.parse(raw)); } catch { return undefined; }
}

export interface TagsWrite { path: string; written: boolean; removed?: boolean }

/**
 * Writerロックを持つ呼び出し元から使う。タグの一覧をアプリが読む派生物として書く（内容が変わったときだけ）。
 * タグを含む記録が1件もなければ書かず、前に書いた一覧があれば消す。
 */
export async function rebuildTagsLocked(config: HubConfig, vault: Vault, units: EffectiveInput[], now = new Date()): Promise<TagsWrite> {
  const built = buildTagIndex(config, units, now), raw = await vault.read(tagIndexPath);
  if (!built.tags.length) {
    if (raw === undefined) return { path: tagIndexPath, written: false };
    await vault.remove(tagIndexPath);
    return { path: tagIndexPath, written: false, removed: true };
  }
  let old: TagIndex | undefined;
  if (raw !== undefined) try { old = tagIndexSchema.parse(JSON.parse(raw)); } catch { /* 壊れた一覧は書き直す。 */ }
  if (old && JSON.stringify({ ...old, generated_at: '' }) === JSON.stringify({ ...built, generated_at: '' })) return { path: tagIndexPath, written: false };
  await vault.write(tagIndexPath, JSON.stringify(built, null, 2) + '\n');
  return { path: tagIndexPath, written: true };
}

/** タグの一覧を作り直す。入力の読み取りはWriterロックの外で行い、ロックを持つ時間を短くする（人ごとの見返しと同じ）。 */
export async function rebuildTags(config: HubConfig, now = new Date()): Promise<TagsWrite> {
  const vault = new Vault(config), units = await readEffectiveInputs(config);
  return vault.withLock(() => rebuildTagsLocked(config, vault, units, now));
}

/** CLI向け: タグの一覧の本文（書き込まない）。 */
export function tagIndexText(index: TagIndex, limit = 100): string {
  if (!index.tags.length) return 'タグを含む記録はありません（メモの本文に #タグ を書くと、次の整理の後に数えます）';
  const lines = index.tags.slice(0, limit).map(t => `#${t.tag}  ${t.count}件  最後に使った日時: ${t.last_at}`);
  const rest = index.tags.length - Math.min(limit, index.tags.length) + index.omitted;
  if (rest > 0) lines.push(`ほか${rest}個のタグ（--limit で増やせます）`);
  return lines.join('\n');
}
