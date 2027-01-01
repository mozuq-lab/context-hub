import { expect, vi } from 'vitest';
import { capture } from '../src/capture.js';
import { readNowItems } from '../src/item-resolutions.js';
import { MockLlm } from '../src/llm.js';
import { organize } from '../src/organize.js';
import { addProject } from '../src/projects.js';
import { workflowSetup } from './workflow-fixtures.js';

export const roots: string[] = [];
export const parts = ['風車の調整を頼む。','帆船の公開日はいつにするか。','両方の展示順はどうするか。','劇場の看板を作る。'];
const response = JSON.stringify({ category: 'unclassified', summary: '展示会の相談', project_candidates: ['wind', 'ship'].map(id => ({ id, confidence: 1 })),
  next_action_suggestions: [], extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null,
  segments: [...parts.map((quote, part) => ({ part, quote, role: (part === 0 || part === 3) ? 'task_candidate' : 'question_candidate',
    project_candidates: [['wind'], ['ship'], ['wind','ship'], []][part] })),
    { part: 2, quote: parts[2], role: 'question_candidate', project_candidates: ['ship'] }] });
export async function setup(project?: string, options: { omit?: boolean; ambiguous?: boolean; exclude?: boolean } = {}) {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'wind', title: '風車', not_doing: options.exclude ? ['調整'] : [] });
  await addProject(config, { id: 'ship', title: '帆船' });
  const saved = await capture(config, { source: 'cli', text: parts.join('\n\n'), occurredAt: '2026-01-02T01:00:00Z', receivedAt: '2026-01-02T01:00:00Z', project });
  const output = JSON.parse(response);
  if (options.omit) delete output.segments[0].project_candidates;
  if (options.ambiguous) output.segments[0].project_candidates = ['wind', 'ship'];
  const model = new MockLlm([JSON.stringify(output)]), complete = vi.spyOn(model, 'complete');
  expect((await organize(config, model)).failed).toBe(0);
  const rows = async (id: string) => {
    const list = await readNowItems(vault, id);
    return [...list?.items ?? [], ...list?.proposals ?? []].map(i => i.text);
  };
  return { config, vault, saved, rows, complete };
}
