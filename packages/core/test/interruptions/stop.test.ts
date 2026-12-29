import { expect, test } from 'vitest';
import { comparable, difference } from './stop.js';

/** 止めた方と止めない方のVaultを比べる仕組み（stop.ts）の確かめ。 */
test('作り直した一覧の「何時何分」が、始める前と同じ分でも次の分でも、同じものとして比べる', () => {
  const at = (minute: string) => new Map([['REVIEW.md', `期間: 2026-12-26 23:${minute} 〜 2026-12-29 23:${minute} Asia/Tokyo\n`]]), before = at('42');
  expect(difference(comparable(at('43'), before), comparable(at('42'), before))).toEqual([]);
});

test('始める前からあった記録のIDと日時は、別の値になれば差として示す', () => {
  const at = (time: string, id: string) => new Map([['90_system/x.json', JSON.stringify({ created_at: time, id })]]), before = at('2026-12-29T14:42:00.123Z', 'A'.repeat(26));
  expect(difference(comparable(at('2026-12-29T14:43:00.456Z', 'A'.repeat(26)), before), comparable(before, before))).toHaveLength(2);
  expect(difference(comparable(at('2026-12-29T14:42:00.123Z', 'B'.repeat(26)), before), comparable(before, before))).toHaveLength(2);
});
