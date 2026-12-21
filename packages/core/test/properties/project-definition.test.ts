import { expect, test } from 'vitest';
import * as fc from 'fast-check';
import { lineText, memoText, options, timeout } from './arbitraries.js';
import { normalizeDefinition, withDefinition, type ProjectDefinition } from '../../src/project-definition.js';
import { frontmatterParts, replaceKeyLine, withFrontmatterBody } from '../../src/frontmatter-lines.js';
import { notDoingLines } from '../../src/project-not-doing.js';
import { parseMarkdown } from '../../src/storage.js';

// project.md の1項目を書き換えても、ほかの行・コメント・本文は1バイトも変わらず、書いた値は読み直すと同じ値に戻る。

/** 正規化した（本人が送れる）定義。正規化で断る値は除く。 */
const definition = fc.record({
  title: lineText(40), aliases: fc.array(lineText(), { maxLength: 4 }), keywords: fc.array(lineText(), { maxLength: 4 }),
  outcome: memoText(60), notDoing: fc.array(lineText(40), { maxLength: 5 }),
}, { requiredKeys: ['title', 'aliases', 'keywords'] }).map(raw => { try { return normalizeDefinition(raw); } catch { return undefined; } })
  .filter((d): d is ProjectDefinition => d !== undefined);

/** 人が書いたproject.mdの形（一覧の書き方・コメント・ほかのキー・改行コード・本文）。 */
const projectFile = fc.record({
  eol: fc.constantFrom('\n', '\r\n'),
  aliases: fc.constantFrom('flow', 'block', 'indented', 'missing'),
  keywords: fc.constantFrom('flow', 'block', 'indented', 'missing'),
  comment: fc.boolean(), outcome: fc.constantFrom('none', 'line', 'block'), notDoing: fc.constantFrom('none', 'flow', 'block'),
  body: memoText(60),
}).map(f => {
  const list = (key: string, style: string, items: string[]) => style === 'missing' ? [] : style === 'flow' ? [`${key}: [${items.join(', ')}]${f.comment ? ' # 一覧のコメント' : ''}`]
    : [`${key}:${f.comment ? ' # 一覧のコメント' : ''}`, ...items.map(i => `${style === 'indented' ? '  ' : ''}- ${i}`)];
  const lines = ['id: hub', `title: 集約ツール${f.comment ? ' # 名前のコメント' : ''}`, ...(f.comment ? ['# 前のコメントの行'] : []),
    ...list('aliases', f.aliases, ['ハブ', '集約']), 'status: active # 状態', ...list('keywords', f.keywords, ['同期', 'メモ']),
    ...(f.outcome === 'line' ? ['outcome: 毎朝ひらく'] : f.outcome === 'block' ? ['outcome: |-', '  毎朝ひらく', '  迷わない'] : []),
    ...(f.notDoing === 'flow' ? ['not_doing: [iOS版]'] : f.notDoing === 'block' ? ['not_doing:', '  - iOS版', '  - 有料プラン'] : []),
    'owner: { name: 本人 } # 持ち主', ...(f.comment ? ['# 後ろのコメントの行'] : [])];
  return { raw: `---${f.eol}${lines.join(f.eol)}${f.eol}---${f.eol}${f.body}`, keep: ['id: hub', 'status: active # 状態', 'owner: { name: 本人 } # 持ち主', ...(f.comment ? ['# 前のコメントの行', '# 後ろのコメントの行'] : [])], body: f.body, eol: f.eol };
});

test('名前・別名・キーワード・望む結果・やらないことの書き戻しは、送れる値ならどれも書け、読み直すと同じ値で、ほかの行と本文を変えない', async () => {
  await fc.assert(fc.property(projectFile, definition, (file, value) => {
    const next = withDefinition(file.raw, value);
    const parsed = parseMarkdown(next).meta as Record<string, unknown>;
    expect({ title: parsed.title, aliases: parsed.aliases, keywords: parsed.keywords }).toEqual({ title: value.title, aliases: value.aliases, keywords: value.keywords });
    if (value.outcome !== undefined) expect(value.outcome ? parsed.outcome : parsed.outcome ?? '').toBe(value.outcome);
    if (value.notDoing !== undefined) expect(notDoingLines(parsed.not_doing)).toEqual(value.notDoing);
    // 本文（frontmatterの後ろ）は1バイトも変わらない。
    expect(frontmatterParts(next).rest).toBe(frontmatterParts(file.raw).rest);
    // 書き換えないキーの行とコメントの行は、そのまま残る（改行コードも保つ）。
    const lines = frontmatterParts(next).body.split(file.eol);
    for (const line of file.keep) expect(lines).toContain(line);
    const written = frontmatterParts(next).body;
    if (file.eol === '\n') expect(written).not.toContain('\r');
    else expect(written.replace(/\r\n/g, '')).not.toMatch(/[\r\n]/);
    // 制御文字・行区切りはそのまま書かず、引用符の中のエスケープにする（ほかのツールで読めなくなったり、行が分かれたりしないように）。
    expect(written.replace(/\r?\n/g, '')).not.toMatch(/[\p{Cc}\u2028\u2029]/u);
    // もう一度同じ値を書いても変わらない。
    expect(withDefinition(next, value)).toBe(next);
  }), options);
}, timeout);

test('frontmatterの分け方は元に戻せ、1つのキーの行の置き換えはほかの行を変えない', async () => {
  await fc.assert(fc.property(fc.array(lineText(20), { maxLength: 6 }), memoText(), fc.constantFrom('\n', '\r\n'), (lines, body, eol) => {
    const safe = lines.map(l => l.replace(/[\r\n]/g, ' ')).filter(l => l !== '---');
    const raw = `---${eol}${['id: hub', ...safe].join(eol)}${eol}---${eol}${body}`;
    const parts = frontmatterParts(raw);
    expect(withFrontmatterBody(parts, parts.body)).toBe(raw);
    const before = parts.body.split(/\r?\n/), after = replaceKeyLine(before, 'status', 'status: paused');
    const at = before.findIndex(l => /^status\s*:/.test(l));
    expect(after.filter((_, i) => i !== (at >= 0 ? at : after.length - 1))).toEqual(at >= 0 ? before.filter((_, i) => i !== at) : before);
  }), options);
}, timeout);
