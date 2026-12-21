import { expect, test } from 'vitest';
import * as fc from 'fast-check';
import { memoText, options, timeout } from './arbitraries.js';
import { clipText, listText, nowText, sliceUnits } from '../../src/markdown-text.js';

const loneSurrogate = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

test('一覧の行とNOWの行に埋め込む文は1行で、HTML・コメントの開始と表の区切りを残さない', async () => {
  await fc.assert(fc.property(memoText(80), text => {
    const list = listText(text), now = nowText(text);
    expect(list).not.toMatch(/[\r\n|<]/);
    expect(now).not.toMatch(/[\r\n]/);
    expect(now).not.toContain('<!--');
    // 角括弧・バッククォート・バックスラッシュは、どれも「\」を付けて無効にしてある（直前の「\」の数が奇数）。
    for (const m of list.matchAll(/[[\]`]/g)) {
      const slashes = /\\*$/.exec(list.slice(0, m.index))![0].length;
      expect(slashes % 2).toBe(1);
    }
  }), options);
}, timeout);

test('上限で切った行は上限の文字数（と「…」）を超えず、切らなければ無害化しただけの行になる', async () => {
  await fc.assert(fc.property(memoText(80), fc.integer({ min: 1, max: 60 }), (text, limit) => {
    const clipped = clipText(text, limit, s => s);
    const chars = Array.from(text);
    if (chars.length > limit) expect(clipped).toBe(chars.slice(0, limit).join('') + '…');
    else expect(clipped).toBe(text);
    expect(clipText(text, limit)).toBe(chars.length > limit ? listText(chars.slice(0, limit).join('')) + '…' : listText(text));
  }), options);
}, timeout);

test('UTF-16の位置で切っても、サロゲートペアの片側だけを残さない', async () => {
  const text = fc.string({ unit: fc.constantFrom('a', 'あ', '😀', '🇯🇵', '👨‍👩‍👧', '\u0301'), maxLength: 20 });
  await fc.assert(fc.property(text, fc.nat(60), fc.nat(60), (s, a, b) => {
    const [start, end] = a <= b ? [a, b] : [b, a];
    const out = sliceUnits(s, start, end);
    expect(out).not.toMatch(loneSurrogate);
    expect(s.includes(out)).toBe(true);
  }), options);
}, timeout);
