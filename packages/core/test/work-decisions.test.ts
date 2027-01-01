import { rm } from 'node:fs/promises';
import { afterEach, expect, test, vi } from 'vitest';
import { answerQuestion, readAskRecords } from '../src/ask.js';
import { MockLlm } from '../src/llm.js';
import { ingest, readIntakeReceipts } from '../src/intake.js';
import { applyWork, readWork, relatedDecisions } from '../src/work/service.js';
import { packet } from './workflow-fixtures.js';
import { roots, setup } from './topic-fixtures.js';

afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));
const req = (n: number) => 'REQ-' + String(n).padStart(32, '0');

test('T16 相談を送信前にやめる、応答が失敗する、回答と案を読む。どれも本人の決定を作らない', async () => {
  const { config, vault } = await setup();
  const text = '帆船の公開日はいつにするか';
  const { item_id } = await applyWork(config, req(1), { action: 'create', kind: 'question', project_id: 'ship', text });
  const model = new MockLlm(), complete = vi.spyOn(model, 'complete');
  expect((await readWork(config)).activeDecisions).toEqual([]);
  expect(complete).not.toHaveBeenCalled();
  complete.mockRejectedValueOnce(new Error('応答なし'));
  expect((await answerQuestion(config, model, text)).status).toBe('failed');
  expect(complete).toHaveBeenCalledTimes(1);
  const answer = await answerQuestion(config, model, text);
  expect(answer.status).toBe('answered');
  expect(answer.sentences.length).toBeGreaterThan(0);
  await applyWork(config, req(2), { action: 'edit', item_id, expected_revision: 1, options: ['土曜','日曜'] });
  expect((await readWork(config)).activeDecisions).toEqual([]);
  expect((await readAskRecords(vault)).records).toEqual([]);
  expect(complete).toHaveBeenCalledTimes(2);
});

test('T09 本人受付から届いた有効な結論だけを同一所属の判断の照合対象とする', async () => {
  const { config } = await setup();
  const fields = { operation: 'work-change', version: 1, confirmed: true };
  const command = { action: 'record_decision', project_id: 'ship', conclusion: '土曜に公開' };
  await packet(config, fields, JSON.stringify(command));
  expect((await ingest(config)).accepted).toBe(1);
  const [receipt] = await readIntakeReceipts(config);
  const data = await readWork(config);
  const { decision_id } = data.activeDecisions[0]!;
  expect(receipt).toMatchObject({ result: { work: { decision_id, series_revision: 1 } } });
  expect(relatedDecisions(data, 'wind')).toEqual([]);
  expect(relatedDecisions(data, 'ship')).toMatchObject([{ decision_id, conclusion: command.conclusion }]);
  await applyWork(config, req(2), { action: 'withdraw', decision_id, expected_series_revision: 1 });
  expect(relatedDecisions(await readWork(config), 'ship')).toEqual([]);
});
