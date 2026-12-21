import { expect, test } from 'vitest';
import * as fc from 'fast-check';
import { cleanLine, lineText, longText, memoText, options, timeout } from './arbitraries.js';
import { normalizeTerms, normalizeDefinition, projectDefinitionSchema, definitionLimitMessage } from '../../src/project-definition.js';
import { cleanNotDoingLine, normalizeNotDoing, notDoingLines, notDoingLimitMessage, PROJECT_NOT_DOING_CHARS, PROJECT_NOT_DOING_MAX } from '../../src/project-not-doing.js';
import { extractTags, tagKey } from '../../src/tags.js';
import { linkKey, parseLinks } from '../../src/record-links.js';
import { normalizeShortNote } from '../../src/markdown-text.js';
import { normalizeOutcome } from '../../src/projects.js';

// 正規化は2回しても同じ（冪等）で、結果は検証のschemaを通るか、決まった文で断る（ほかの例外で落ちない）。

test('別名・キーワードの正規化は冪等で、空・前後の空白・重なり（全角半角・大文字小文字）を残さない', async () => {
  await fc.assert(fc.property(fc.array(lineText(), { maxLength: 8 }), values => {
    const once = normalizeTerms(values);
    expect(normalizeTerms(once)).toEqual(once);
    for (const term of once) { expect(term).toBe(term.trim()); expect(term).not.toMatch(/[\r\n\t]/); expect(term.length).toBeGreaterThan(0); }
    expect(new Set(once.map(t => t.normalize('NFKC').toLocaleLowerCase())).size).toBe(once.length);
  }), options);
}, timeout);

test('やらないことの行の整え方と読み方は冪等で、正規化は上限を超えれば決まった文で断る', async () => {
  await fc.assert(fc.property(lineText(40), line => { expect(cleanNotDoingLine(cleanNotDoingLine(line))).toBe(cleanNotDoingLine(line)); }), options);
  await fc.assert(fc.property(fc.oneof(memoText(), fc.array(longText, { maxLength: 7 })), value => {
    const lines = notDoingLines(value);
    expect(notDoingLines(lines)).toEqual(lines);
    for (const l of lines) expect(l).not.toMatch(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/);
  }), options);
  await fc.assert(fc.property(fc.array(longText, { maxLength: 7 }), values => {
    let out: string[];
    try { out = normalizeNotDoing(values); }
    catch (error) { expect((error as Error).message).toBe(notDoingLimitMessage); return; }
    expect(out.length).toBeLessThanOrEqual(PROJECT_NOT_DOING_MAX);
    for (const l of out) expect(Array.from(l).length).toBeLessThanOrEqual(PROJECT_NOT_DOING_CHARS);
    expect(normalizeNotDoing(out)).toEqual(out);
  }), options);
}, timeout);

test('プロジェクトの定義の正規化は冪等で、schemaを通るか決まった例外で断る', async () => {
  await fc.assert(fc.property(fc.record({ title: lineText(40), aliases: fc.array(lineText(), { maxLength: 4 }), keywords: fc.array(lineText(), { maxLength: 4 }), outcome: memoText(60), notDoing: fc.array(lineText(40), { maxLength: 6 }) }, { requiredKeys: ['title', 'aliases', 'keywords'] }), value => {
    let once;
    try { once = normalizeDefinition(value); }
    catch (error) {
      // 上限・空の名前は zod の検証か、望む結果・やらないことの決まった文で断る。
      const message = (error as Error).message;
      expect(error instanceof Error && (error.name === 'ZodError' || message.startsWith('望む結果') || message === notDoingLimitMessage || message === definitionLimitMessage)).toBe(true);
      return;
    }
    expect(projectDefinitionSchema.safeParse(once).success).toBe(true);
    expect(normalizeDefinition(once)).toEqual(once);
  }), options);
  await fc.assert(fc.property(memoText(80), text => {
    let once: string;
    try { once = normalizeOutcome(text); } catch (error) { expect((error as Error).message).toMatch(/^望む結果/); return; }
    expect(normalizeOutcome(once)).toBe(once);
  }), options);
}, timeout);

test('短いひとことの整え方は冪等で、前後に空の行・行末の空白を残さない', async () => {
  await fc.assert(fc.property(memoText(), text => {
    const once = normalizeShortNote(text);
    if (once === null) return;
    expect(normalizeShortNote(once)).toBe(once);
    expect(once).not.toMatch(/\r/);
    for (const l of once.split('\n')) expect(l).toBe(l.trimEnd());
  }), options);
}, timeout);

test('タグとリンクの名前を比べる形は冪等で、タグとリンクはコードブロック・インラインコードの中を拾わない', async () => {
  await fc.assert(fc.property(lineText(), text => {
    expect(tagKey(tagKey(text))).toBe(tagKey(text));
    expect(linkKey(linkKey(text))).toBe(linkKey(text));
  }), options);
  // 語はコードの印（`・~）と角括弧・#を含まない（含むと、どこまでがコードかが変わる）。
  await fc.assert(fc.property(memoText(), cleanLine(12).filter(w => !/[`~\[\]#\\]/.test(w)), (text, word) => {
    const fenced = `${text}\n\n\`\`\`\n#${word} [[${word}]]\n\`\`\`\n`;
    // 本文の中にフェンスの行があると、どこまでがコードかが変わるので、フェンスのない本文だけで比べる（タグはNFKCにそろえた後で探すので、そろえた本文でも確かめる）。
    if ([text, text.normalize('NFKC')].some(t => /^ {0,3}(`{3,}|~{3,})/m.test(t))) return;
    expect(extractTags(fenced)).toEqual(extractTags(text));
    expect(parseLinks(fenced)).toEqual(parseLinks(text));
    expect(extractTags(`\`#${word}\``)).toEqual([]);
    expect(parseLinks(`\`[[${word}]]\``)).toEqual([]);
  }), options);
  await fc.assert(fc.property(memoText(), text => {
    for (const tag of extractTags(text)) { expect(tag).not.toMatch(/\s/); expect(tag.startsWith('/')).toBe(false); }
    for (const link of parseLinks(text)) { expect(link.target).toBe(link.target.trim()); expect(link.target).not.toMatch(/[\[\]\n\r]/); }
  }), options);
}, timeout);
