import { z } from 'zod';
import { requestBase } from '../fields.js';
import { defineOperation } from '../operation.js';
import { resultSchema, WorkError } from '../../work/model.js';
import { applyWork } from '../../work/service.js';

// 本人が確認した構造化依頼だけを扱う。本文の自由記述から操作を推測しない。
export const workChange = defineOperation({
  operation: 'work-change',
  request: z.object({ ...requestBase, operation: z.literal('work-change'), version: z.literal(1),
    confirmed: z.literal(true), text: z.string() }).strict(),
  result: z.object({ work: resultSchema }).strict(),
  checkText(text, _packet, max) {
    if (!text.trim() || text.length > max) throw new Error('本人の操作の本文が空か上限を超えています');
  },
  async run({ config, id, packet }) {
    let command: unknown;
    try { command = JSON.parse(packet.text); } catch { throw new WorkError('invalid'); }
    const work = await applyWork(config, id, command);
    // 受領と一覧の反映を分ける。世代の生成で止まっても確定した依頼は次の更新で反映できる。
    const { refreshWork } = await import('../../work/publication.js');
    await refreshWork(config).catch(() => undefined);
    return { work };
  },
});
