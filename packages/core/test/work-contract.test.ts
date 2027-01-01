import { readFile } from 'node:fs/promises';
import { expect, test } from 'vitest';
import { defaultConfig } from '../src/config.js';
import { todayIn } from '../src/day-rule.js';
import { hash } from '../src/storage.js';
import { candidateSchema, decisionSchema, itemSchema, type WorkItem } from '../src/work/model.js';
import { workScreen, type WorkScreen } from '../src/work/screen.js';
import type { WorkData } from '../src/work/service.js';
import { buildWorkView } from '../src/work/views.js';

const config = defaultConfig('fixture-vault', 'fixture-state');
const now = new Date('2026-10-05T03:00:00Z'), day = todayIn(config, now);
const confirm = {
  unread: { total: 0, rows: [] }, conflicts: { total: 1, rows: [{ project_id: 'gallery' }] },
  questions: { total: 0, rows: [] }, replies: { total: 0, rows: [] },
  policies: { total: 0, rows: [] }, proposals: { total: 0, rows: [] },
};
const id = (prefix: string, n: number) => prefix + '-' + String(n).padStart(26, '0');
const notes = new Map([
  [id('IN', 1), '案内図を印刷する'],
  [id('IN', 2), '展示の順番をどうする？'],
  [id('IN', 3), '雨の日はどこで開く？'],
]);
function source(n: number) {
  const input_id = id('IN', n);
  return { input_id, revision: input_id, start: 0, end: [...notes.get(input_id)!].length };
}

// 時刻とIDを固定した架空の展示会。正本や端末設定のファイルを使わず画面の受け渡しだけを確かめる。
function exhibition(): WorkData {
  const task = itemSchema.parse({ item_id: id('WI', 1), revision: 1, kind: 'task', state: 'open', project_id: 'gallery',
    text: '案内図を印刷する', sources: [source(1)], legacy_keys: [], marks: [] });
  const selected = { ...task, revision: 2, note: '試し刷りは青い紙', due: day };
  const question = itemSchema.parse({ ...task, item_id: id('WI', 2), kind: 'question', project_id: null,
    text: '展示係サンプルに何を頼む？', sources: [] });
  const waiting = { ...question, revision: 2, waiting_for: '展示係サンプル', options: ['照明の準備', '看板の準備'] };
  const original = itemSchema.parse({ ...task, item_id: id('WI', 3), kind: 'question', text: '展示の順番をどうする？', sources: [source(2)] });
  const decided = { ...original, revision: 2, state: 'decided' as const };
  const decision = decisionSchema.parse({ decision_id: id('WD', 1), series_id: id('WS', 1), item_id: decided.item_id,
    project_id: decided.project_id, state: 'active', sources: decided.sources, conclusion: '季節順に並べる',
    reason: '色の変化を見せたい', alternatives: ['作品の大きさ順'] });
  const series = [{ series_id: decision.series_id, revision: 1, head_id: decision.decision_id }];
  const ref = source(3);
  const candidate = candidateSchema.parse({ source_ref: ref, kind: 'question', quote: notes.get(ref.input_id),
    candidate_id: 'CA-' + hash(JSON.stringify([ref.input_id, ref.revision, ref.start, ref.end, 'question'])),
    title: '雨の日の開催場所', project_id: null, legacy_keys: [] });
  const picks = [{ item_id: task.item_id, day, keep: false }];
  const history: WorkData['history'] = [];
  let head: string | null = null;
  function record(action: 'create' | 'edit' | 'decide', item: WorkItem) {
    const sequence = history.length + 1, request_id = 'REQ-' + String(sequence).padStart(32, '0');
    history.push({
      schema_version: 1, sequence, previous: head, request_id, request_hash: hash(request_id), action,
      recorded_at: new Date(now.getTime() - (10 - sequence) * 60_000).toISOString(),
      items: [item], replies: [], ...(item === task ? { picks } : {}),
      decisions: action === 'decide' ? [decision] : [], series: action === 'decide' ? series : [],
      result: { item_id: item.item_id, revision: item.revision, deduped: false, ...(action === 'decide'
        ? { decision_id: decision.decision_id, series_id: decision.series_id, series_revision: 1 } : {}) },
    });
    head = hash(JSON.stringify(history.at(-1), null, 2) + '\n');
  }
  record('create', task);
  record('edit', selected);
  record('create', question);
  record('edit', waiting);
  record('create', original);
  record('decide', decided);
  return {
    head, history, project_ids: ['gallery'], items: [selected, waiting, decided], picks, candidates: [candidate],
    changes: [], replies: [], series, decisions: [decision], activeDecisions: [decision], corrections: [],
    legacy: { items: [], picks: [], judgments: [], handled_keys: [], problems: [], tracked: [] },
  };
}

test('アプリ用の見本は本人の操作を含む同じ世代の画面と一致し、各欄から項目・決定・原文に戻れる', async () => {
  const screen: WorkScreen = JSON.parse(await readFile(new URL('./fixtures/work-screen.json', import.meta.url), 'utf8'));
  expect(screen).toStrictEqual(workScreen(buildWorkView(config, exhibition(), now, confirm)));
  const { view, summary } = screen;
  expect(view.confirm.conflicts.rows.map(c => c.project_id)).toEqual(view.project_ids);
  expect(view.confirm).not.toHaveProperty('candidates');
  expect(summary.counts).toEqual({ tasks: 1, questions: 1, decisions: 1 });
  expect(summary.item_ids).toEqual([id('WI', 1), id('WI', 2)]);
  expect(summary.today).toEqual([{ item_id: id('WI', 1), reasons: ['selected', 'due'] }]);
  expect(summary.due).toEqual(view.picks.map(p => p.item_id));
  expect(summary.waiting).toEqual([id('WI', 2)]);
  expect(summary.candidate_ids).toEqual(view.candidates.map(c => c.candidate_id));
  expect(view.candidates).toMatchObject([{ kind: 'question', project_id: null }]);
  expect(summary.decision_ids).toEqual(view.series.map(s => s.head_id));
  expect(view.active_decision_ids).toEqual(summary.decision_ids);
  expect(view.history[0]).toMatchObject({ action: 'decide', decision_id: summary.decision_ids[0], item_id: id('WI', 3) });
  for (const row of view.history) {
    expect(view.items.some(i => i.item_id === row.item_id && i.revision >= row.revision!)).toBe(true);
    if (row.decision_id) expect(view.decisions).toContainEqual(expect.objectContaining({
      decision_id: row.decision_id, series_id: row.series_id, item_id: row.item_id,
    }));
  }
  for (const item of view.items) {
    if (item.project_id) expect(view.project_ids).toContain(item.project_id);
    for (const ref of item.sources) {
      expect(ref.revision).toBe(ref.input_id);
      expect([...notes.get(ref.revision)!].slice(ref.start, ref.end).join('')).toBe(item.text);
    }
  }
  for (const decision of view.decisions) {
    expect(view.items.find(i => i.item_id === decision.item_id)).toMatchObject({
      state: 'decided', sources: decision.sources, project_id: decision.project_id,
    });
  }
  for (const { source_ref: ref, quote } of view.candidates) {
    expect([...notes.get(ref.revision)!].slice(ref.start, ref.end).join('')).toBe(quote);
  }
});
