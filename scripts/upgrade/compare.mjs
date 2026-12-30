// 前の版で作ったVaultと、新しい版で動かした後のVaultを比べる（upgrade-check.mjsが使う）。
// どの版の本体も使わず、ファイルだけを読む。比べ方の規則だけをここに置き、テスト（packages/core/test/upgrade-check.test.ts）で確かめる。
import { createHash } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

/**
 * 新しい版が作り直してよい生成物。ここにない、前からあるファイルは、更新しても1バイトも変わってはいけない（原文・本人の記録・受領記録・定義）。
 * 新しい生成物を足したときは、ここにも足す（前の版のVaultにもあって、内容が変わったときだけ失敗するので、足し忘れは次の版の比較で見つかる）。
 */
export const generated = [
  /^(HOME|REVIEW|DIGEST|POLICY)\.md$/,
  /^10_projects\/[^/]+\/(NOW|HISTORY|REFERENCES|POLICY)\.md$/,
  /^40_people\/(PEOPLE|[^/]+\/SUMMARY)\.md$/,
  /^90_system\/(now-items|now-generated|policies|people)\/[^/]+\.json$/,
  /^90_system\/periods\/\d{4}-\d{2}\.json$/,
  /^90_system\/(folds\/checked|review\/index|item-flow|intake-features|now-day-starts|unassigned-actions|someday|idea-index|references|item-titles|item-relations|current-drafts|record-links|project-keyword-hints|wait-replies|decisions|mixed-memos|weekly-review|tags|mcp-access|run-status|screen-state)\.json$/,
];

/**
 * 意図して変えたもの。版をまたいで形を変えたときに、理由を添えてここに足す（理由のない行は失敗にする）。
 * fileは変わってよいファイル、itemはなくなってよい項目の本文、issueは新しく出てよいdoctorの指摘（どれも正規表現）。sinceは変えたPR。
 * @type {{ file?: RegExp, item?: RegExp, issue?: RegExp, reason: string, since: string }[]}
 */
export const intended = [];

/** 項目一覧の欄のうち、本人の記録ではないもの（それ以外の、値のある欄を「印」として比べる）。 */
const NOT_MARKS = new Set(['key', 'section', 'text', 'title', 'label', 'input_id', 'resolution', 'action', 'hints', 'proposals', 'worked']);

/** Vaultの全ファイルのハッシュと、項目一覧。生成した時刻だけの違いは、同じ内容として扱う。 */
export async function snapshot(vaultPath) {
  const files = {}, lists = {}, texts = {};
  const walk = async rel => {
    for (const entry of await readdir(join(vaultPath, rel), { withFileTypes: true })) {
      const path = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) { await walk(path); continue; }
      const raw = await readFile(join(vaultPath, path));
      files[path] = createHash('sha256').update(isGenerated(path) ? withoutTimes(raw.toString('utf8')) : raw).digest('hex');
      const scope = /^90_system\/now-items\/([^/]+)\.json$/.exec(path)?.[1];
      if (scope) lists[scope] = JSON.parse(raw.toString('utf8'));
      if (isGenerated(path) && path.endsWith('.md')) texts[path] = withoutTimes(raw.toString('utf8'));
    }
  };
  await walk('');
  return { files, lists, texts };
}
export const isGenerated = path => generated.some(p => p.test(path));
/** 生成した時刻の欄（ふりかえりの分単位の期間を含む）と、それを含む内容のハッシュだけを伏せる（ほかの日時は内容として比べる）。 */
export const withoutTimes = text => text.replace(/("generated_at":\s*)"[^"]*"/g, '$1"-"').replace(/^(generated_(?:at|hash): |生成時点: ).*$/gm, '$1-').replace(/^(期間: ).*\d{2}:\d{2} 〜 .*$/gm, '$1-');

const marksOf = item => Object.entries(item).filter(([k, v]) => !NOT_MARKS.has(k) && v !== null && v !== undefined);
const name = (scope, item) => `${scope}「${item.label ?? ''}${item.text}」`;
/** 前の値の欄がすべて今も同じか（新しい版が足した欄は問わない）。 */
function keeps(before, after) {
  if (Array.isArray(before)) return Array.isArray(after) && before.length === after.length && before.every((v, i) => keeps(v, after[i]));
  if (before !== null && typeof before === 'object') return after !== null && typeof after === 'object' && Object.entries(before).every(([k, v]) => v === undefined || keeps(v, after[k]));
  return before === after;
}
const allowed = (rules, kind, value) => rules.some(r => r[kind]?.test(value));

/** 更新の前後を比べ、問題の一覧を返す。 */
export function compareUpgrade(before, after, rules = intended) {
  const problems = [];
  for (const r of rules) if (!r.reason?.trim() || !r.since?.trim()) problems.push('意図した変更の一覧に、理由（reason）かPR（since）のない行があります');
  for (const [path, hash] of Object.entries(before.files)) {
    if (allowed(rules, 'file', path)) continue;
    if (after.files[path] === undefined) problems.push(`ファイルがなくなりました: ${path}`);
    else if (!isGenerated(path) && after.files[path] !== hash) problems.push(`原文か記録が書き換わりました: ${path}`);
  }
  for (const [scope, list] of Object.entries(before.lists)) {
    const now = after.lists[scope]?.items ?? [], folds = after.lists[scope]?.folds ?? [], used = new Set();
    // 同じキーを先に、次に同じ欄・同じ本文の項目を探す。1つの項目を2回数えない。
    const find = item => now.find(i => i.key === item.key && !used.has(i.key)) ?? now.find(i => i.section === item.section && i.text === item.text && !used.has(i.key) && !(list.items ?? []).some(b => b.key === i.key));
    for (const item of list.items ?? []) {
      if (allowed(rules, 'item', item.text)) continue;
      const found = find(item);
      if (found) used.add(found.key);
      if (item.resolution) { if (found && !found.resolution) problems.push(`片付けた項目が戻りました: ${name(scope, item)}`); continue; }
      // ほぼ同じ行としてまとめた行は、まとめ先の項目に残っていればよい。
      const fold = found ? undefined : folds.find(f => f.key === item.key), kept = found ?? (fold && now.find(i => i.key === fold.into.key));
      if (!kept) { problems.push(`片付いていない項目がなくなりました: ${name(scope, item)}`); continue; }
      if (kept.resolution) { problems.push(`片付いていない項目が片付いたことになりました: ${name(scope, item)}`); continue; }
      for (const [mark, value] of marksOf(item)) if (!keeps(value, kept[mark])) problems.push(`項目の印が${kept[mark] == null ? 'なくなりました' : '変わりました'}: ${name(scope, item)}の${mark}`);
    }
  }
  return problems;
}

/** 動かすたびに書き換わるのが正しい生成物（動いた時刻の記録そのもの）。 */
const EVERY_RUN = new Set(['90_system/run-status.json']);
/** 続けて動かした2回目で、書き換わったファイル。 */
export function compareSettled(first, second) {
  const paths = new Set([...Object.keys(first.files), ...Object.keys(second.files)]);
  return [...paths].filter(p => first.files[p] !== second.files[p] && !(EVERY_RUN.has(p) && first.files[p] && second.files[p])).sort().map(p => `2回目の実行で${first.files[p] === undefined ? '増えました' : second.files[p] === undefined ? 'なくなりました' : '書き換わりました'}: ${p}`);
}

/** 新しい版のdoctorの指摘のうち、前からなかったもの。 */
export function newIssues(before, after, rules = intended) {
  return after.filter(i => !before.includes(i) && !allowed(rules, 'issue', i)).map(i => `doctorに新しい指摘が出ました: ${i}`);
}

/**
 * 見本の記録の名前（節目・数字・資料など）が、前は載っていた生成物から消えていないか。項目一覧に出ない記録を、新しい版が読まなくなったことに気付くため。
 * 最近の記録だけを並べるREVIEW・DIGESTは、新しい記録が届くと入れ替わるので見ない。どの生成物にも載らない名前は見本の誤りなので、それも知らせる。
 */
export function compareNames(before, after, names) {
  return names.flatMap(word => {
    const paths = Object.keys(before.texts).filter(p => p !== 'REVIEW.md' && p !== 'DIGEST.md' && before.texts[p].includes(word)).sort();
    if (!paths.length) return [`見本の記録がどの生成物にも載っていません（scripts/upgrade/sample.mjsを確かめてください）: ${word}`];
    return paths.filter(p => !(after.texts[p] ?? '').includes(word)).map(p => `生成物から記録がなくなりました: ${p}の「${word}」`);
  });
}

/** 生成物（.md）の行の違い（参考）。 */
export function changedLines(before, after) {
  return Object.keys(before.texts).sort().flatMap(path => {
    const a = before.texts[path].split('\n'), b = (after.texts[path] ?? '').split('\n');
    const removed = a.filter(l => !b.includes(l)).map(l => `-${l}`), added = b.filter(l => !a.includes(l)).map(l => `+${l}`);
    return removed.length || added.length ? [`--- ${path}`, ...removed, ...added] : [];
  });
}
