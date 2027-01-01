import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';
import { defaultConfig } from '../../core/src/config.js';
import { publicWork } from '../../core/src/work/public.js';
import type { WorkScreen } from '../../core/src/work/screen.js';

const config = defaultConfig('fixture-vault', 'fixture-state');
const fixture = async (name: string) => JSON.parse(await readFile(new URL('../../core/test/fixtures/' + name, import.meta.url), 'utf8'));

test('MCPの見本は本人画面と同じ世代・件数・選択順で、結論と個人用の欄を渡さない', async () => {
  const { view, summary }: WorkScreen = await fixture('work-screen.json');
  const published = { ...publicWork(config, view, []), updating: false };
  expect(published).toStrictEqual(await fixture('work-public.json'));
  expect(published.generation).toBe(summary.generation);
  expect(published.counts).toEqual(summary.counts);
  expect(published.today).toEqual(summary.today);
  expect(published.items.map(i => i.item_id)).toEqual(summary.item_ids);
  expect(published.decisions.map(d => d.decision_id)).toEqual(summary.decision_ids);
  expect(published.items.find(i => i.kind === 'question')?.text).toBe('（非公開）');
  expect(published).not.toHaveProperty('candidates');
  expect(published).not.toHaveProperty('confirm');
  const serialized = JSON.stringify(published);
  for (const item of view.items) {
    for (const text of [item.waiting_for, item.note, ...item.options ?? []]) if (text) expect(serialized).not.toContain(text);
  }
  for (const d of view.decisions) {
    for (const text of [d.conclusion, d.reason, ...d.alternatives ?? []]) if (text) expect(serialized).not.toContain(text);
  }
  for (const row of view.history) expect(serialized).not.toContain(row.request_id);
  const candidate = view.candidates[0]!;
  expect(serialized).not.toContain(candidate.quote);
  const requested = publicWork(config, view, [], { candidates: true });
  expect(requested.counts).toEqual(summary.counts);
  expect(requested.candidates).toEqual([{
    candidate_id: candidate.candidate_id, project_id: null, kind: 'question', quote: candidate.quote,
    unverified: true, source_ref: { input_id: candidate.source_ref.input_id, revision: candidate.source_ref.revision },
  }]);
});
