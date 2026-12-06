import { afterEach, expect, test } from 'vitest';
import { readFile, rm } from 'node:fs/promises';
import { workflowSetup } from './workflow-fixtures.js';
import { capture } from '../src/capture.js';
import { correctInput } from '../src/corrections.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { readEffectiveInputs } from '../src/effective-inputs.js';
import { find } from '../src/retrieve.js';
import { runCycle } from '../src/cycle.js';
import { TAG_MAX_CHARS, buildTagIndex, extractTags, parseTagQuery, rebuildTags, tagIndexPath, tagIndexSchema, tagKey, tagMatches } from '../src/tags.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));

test('本体とアプリで共有する試験データと同じようにタグを拾う', async () => {
  const fixture = JSON.parse(await readFile(new URL('./fixtures/tag-cases.json', import.meta.url), 'utf8')) as { cases: { name: string; text: string; tags: string[]; keys: string[] }[] };
  expect(fixture.cases.length).toBeGreaterThan(10);
  for (const c of fixture.cases) {
    const tags = extractTags(c.text);
    expect(tags, c.name).toEqual(c.tags);
    expect(tags.map(tagKey), c.name).toEqual(c.keys);
  }
  expect(Array.from(extractTags(`#${'あ'.repeat(TAG_MAX_CHARS)}`)[0]!)).toHaveLength(TAG_MAX_CHARS);
});

test('引くタグは # を省いてもよく、入れ子のタグも含める', () => {
  expect(parseTagQuery('#仕事')).toBe('仕事');
  expect(parseTagQuery(' ＃ＡＩ ')).toBe('ai');
  expect(parseTagQuery('仕事/')).toBe('仕事');
  expect(() => parseTagQuery('仕事 会議')).toThrow('空白');
  expect(() => parseTagQuery('#2026')).toThrow('文字を含む');
  expect(() => parseTagQuery('')).toThrow();
  expect(tagMatches('仕事/会議', '仕事')).toBe(true);
  expect(tagMatches('仕事', '仕事')).toBe(true);
  expect(tagMatches('仕事場', '仕事')).toBe(false);
  expect(tagMatches('仕事', '仕事/会議')).toBe(false);
});

async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  const memo = async (text: string, occurredAt: string) => (await capture(config, { source: 'file', kind: 'memo', occurredAt, receivedAt: occurredAt, text })).inputId;
  return { config, vault, memo };
}

test('タグの一覧は記録の数と最後に使った日時を数え、訂正があれば最新の訂正の本文で数える', async () => {
  const { config, vault, memo } = await fixture();
  const a = await memo('本を読んだ #読書 #仕事/会議', '2026-11-01T00:00:00Z');
  const b = await memo('#読書 の続き', '2026-11-03T00:00:00Z');
  const c = await memo('#古いタグ 間違えた', '2026-11-02T00:00:00Z');
  const c2 = (await correctInput(config, c, { source: 'file', text: '#新しいタグ に直した', occurredAt: '2026-11-04T00:00:00Z' })).inputId;
  // 本人が足した行動は記録ではないので数えない。
  await capture(config, { source: 'file', kind: 'action', occurredAt: '2026-11-05T00:00:00Z', receivedAt: '2026-11-05T00:00:00Z', text: '電池を買う #買い物' });
  await organize(config, new MockLlm());
  const index = buildTagIndex(config, await readEffectiveInputs(config), new Date('2026-11-06T00:00:00Z'));
  expect(index.records).toBe(3);
  expect(index.tags.map(t => [t.tag, t.count])).toEqual([['読書', 2], ['新しいタグ', 1], ['仕事/会議', 1]]);
  expect(index.tags[0]!.last_at).toBe('2026-11-03T00:00:00.000Z');

  // 書くのは内容が変わったときだけ。タグを含む記録がなくなれば一覧を消す。
  expect(await rebuildTags(config)).toEqual({ path: tagIndexPath, written: true });
  expect(tagIndexSchema.parse(JSON.parse((await vault.read(tagIndexPath))!)).tags).toHaveLength(3);
  expect(await rebuildTags(config)).toEqual({ path: tagIndexPath, written: false });
  for (const id of [a, b, c2]) await correctInput(config, id, { source: 'file', text: 'タグなし', occurredAt: '2026-11-07T00:00:00Z' });
  expect(await rebuildTags(config)).toEqual({ path: tagIndexPath, written: false, removed: true });
  expect(await vault.read(tagIndexPath)).toBeUndefined();
});

test('秘密情報らしい文字列は伏せた本文から拾う', async () => {
  const { config, memo } = await fixture();
  await memo('鍵 #sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123 と #普通', '2026-11-01T00:00:00Z');
  const index = buildTagIndex(config, await readEffectiveInputs(config));
  expect(index.tags.map(t => t.tag)).toEqual(['普通']);
});

test('検索はタグで絞り込め、検索語を省ける', async () => {
  const { config, memo } = await fixture();
  const a = await memo('週次の会議 #仕事/会議', '2026-11-01T00:00:00Z');
  const b = await memo('机を片付けた #仕事', '2026-11-02T00:00:00Z');
  const c = await memo('仕事 の話だがタグはない', '2026-11-03T00:00:00Z');
  await organize(config, new MockLlm());
  const all = await find(config, '', { tag: '#仕事' });
  expect(all).toContain(a); expect(all).toContain(b); expect(all).not.toContain(c);
  const nested = await find(config, '', { tag: '仕事/会議' });
  expect(nested).toContain(a); expect(nested).not.toContain(b);
  expect(await find(config, '机', { tag: '仕事' })).toContain(b);
  expect(await find(config, '', { tag: '旅行' })).toBe('見つかりません');
  await expect(find(config, '', { tag: '仕 事' })).rejects.toThrow('空白');
});

test('検索のタグはタグの一覧と同じく、最新の訂正の本文で判定して元のメモ1件を返し、行動と伏せた値では引かない', async () => {
  const { config, memo } = await fixture();
  const a = await memo('#旧タグ #仕事/会議 のメモ', '2026-11-01T00:00:00Z');
  const fixed = (await correctInput(config, a, { source: 'file', text: '#新タグ に直した', occurredAt: '2026-11-02T00:00:00Z' })).inputId;
  const b = await memo('#残す の話', '2026-11-03T00:00:00Z');
  const kept = (await correctInput(config, b, { source: 'file', text: '#残す の話（直した）', occurredAt: '2026-11-04T00:00:00Z' })).inputId;
  const action = (await capture(config, { source: 'file', kind: 'action', occurredAt: '2026-11-05T00:00:00Z', receivedAt: '2026-11-05T00:00:00Z', text: '電池を買う' })).inputId;
  await correctInput(config, action, { source: 'file', text: '電池を買う #買い物', occurredAt: '2026-11-06T00:00:00Z' });
  await memo('鍵 #sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123', '2026-11-07T00:00:00Z');
  await organize(config, new MockLlm());
  expect(await find(config, '', { tag: '旧タグ' })).toBe('見つかりません');
  expect(await find(config, '', { tag: '仕事' })).toBe('見つかりません');
  // 結果の行（「- [ID]」）は元のメモだけ。訂正は元のメモの行の訂正の注意に出る。
  const hits = async (tag: string) => [...(await find(config, '', { tag })).matchAll(/^- \[([^\]]+)\]/gm)].map(m => m[1]);
  expect(await hits('新タグ')).toEqual([a]);
  expect(await find(config, '', { tag: '新タグ' })).toContain(fixed);
  expect(await hits('残す')).toEqual([b]);
  expect(kept).toBeTruthy();
  expect(await find(config, '', { tag: '買い物' })).toBe('見つかりません');
  expect(await find(config, '', { tag: 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123' })).toBe('見つかりません');
});

test('cycleはタグの一覧を書き、変わらなければ結果に載せない', async () => {
  const { config, vault, memo } = await fixture();
  await memo('#読書 メモ', '2026-11-01T00:00:00Z');
  const first = await runCycle(config, new MockLlm());
  expect(first.tags).toEqual({ path: tagIndexPath, written: true });
  expect(await vault.read(tagIndexPath)).toContain('"読書"');
  const second = await runCycle(config, new MockLlm());
  expect(second.tags).toBeUndefined();
});
