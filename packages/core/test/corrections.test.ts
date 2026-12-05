import { afterEach, expect, test } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultConfig } from '../src/config.js';
import { Vault } from '../src/storage.js';
import { capture, readInputs } from '../src/capture.js';
import { CorrectionTargetError, correctInput, readCorrectionChains } from '../src/corrections.js';
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))); });
async function setup() { const root = await mkdtemp(join(tmpdir(),'ctx-correct-')); roots.push(root); const config = defaultConfig(join(root,'vault'),join(root,'state')); await new Vault(config).init(); return { config, vault: new Vault(config) }; }
const base = { source: 'cli', occurredAt: '2026-10-03T10:00:00Z' };
test('同時訂正は一本の履歴となり古い対象を拒否する', async () => {
  const { config, vault } = await setup(); const original = await capture(config,{ ...base, text: '原文', kind: 'work-summary', tool: 'codex' });
  const raw = await vault.read(original.path);
  const results = await Promise.allSettled(['訂正A','訂正B'].map(text => correctInput(config,original.inputId,{ ...base, text })));
  expect(results.filter(r => r.status === 'fulfilled')).toHaveLength(1);
  const [chain] = await readCorrectionChains(config); expect(chain.revisions).toHaveLength(1); expect(chain.latest.origin).toBe('ai-self-report');
  expect(await vault.read(original.path)).toBe(raw);
  await expect(correctInput(config, original.inputId,{ ...base, text:'別訂正' })).rejects.toThrow();
  await correctInput(config,chain.latest.id,{ ...base, text:'最新への訂正' }); expect((await readCorrectionChains(config))[0].revisions).toHaveLength(2);
});
test('同じ訂正の再送は後続訂正を巻き戻さない', async () => {
  const { config } = await setup(); const root = await capture(config,{ ...base, text:'最初' });
  const first = await correctInput(config,root.inputId,{ ...base, sourceEventId:'event-1', text:'訂正1' });
  const latest = await correctInput(config,first.inputId,{ ...base, text:'訂正2' });
  expect(await correctInput(config,root.inputId,{ ...base, sourceEventId:'event-1', text:'訂正1' })).toMatchObject({ inputId:first.inputId, deduped:true });
  // 受付IDのない同じ本文は、後に訂正が続いていれば再送とは見なさず、古い対象として拒否する。
  await expect(correctInput(config,root.inputId,{ ...base, text:'訂正1' })).rejects.toMatchObject({ reason:{ code:'stale-correction-target', latest_input_id:latest.inputId } });
  expect((await readCorrectionChains(config))[0].latest.id).toBe(latest.inputId);
  await expect(correctInput(config,root.inputId,{ ...base, sourceEventId:'event-1',text:'違う本文' })).rejects.toThrow();
});
test('訂正件数と合計本文の上限を超える操作を拒否する', async () => {
  const { config } = await setup(); let saved = await capture(config,{ ...base,text:'原文' });
  for (let i=0;i<32;i++) saved = await correctInput(config,saved.inputId,{ ...base,text:`訂正${i}` });
  await expect(correctInput(config,saved.inputId,{ ...base,text:'33番目' })).rejects.toThrow();
  expect(await readInputs(config)).toHaveLength(33);
  const other = await capture(config,{ ...base,text:'x'.repeat(8000) }); let target=other;
  for (let i=0;i<3;i++) target=await correctInput(config,target.inputId,{ ...base,text:'y'.repeat(8000) });
  await expect(correctInput(config,target.inputId,{ ...base,text:'z' })).rejects.toThrow();
});

test('後に訂正が続いた古い対象への同じ本文の訂正は、別イベントなら重複ではなく古い対象として拒否する', async () => {
  const { config } = await setup(); const a = await capture(config,{ ...base, text:'元' });
  const b = await correctInput(config,a.inputId,{ ...base, sourceEventId:'e1', text:'X' });
  const c = await correctInput(config,b.inputId,{ ...base, sourceEventId:'e2', text:'Y' });
  const stale = await correctInput(config,a.inputId,{ source:'app', sourceEventId:'e3', text:'X', occurredAt:base.occurredAt }).then(() => undefined, (e: unknown) => e);
  expect(stale).toBeInstanceOf(CorrectionTargetError);
  expect((stale as CorrectionTargetError).reason).toEqual({ code:'stale-correction-target', latest_input_id:c.inputId });
  // 同じイベントの再送は、後続の訂正があっても元の結果を返す。
  expect(await correctInput(config,a.inputId,{ ...base, sourceEventId:'e1', text:'X' })).toMatchObject({ inputId:b.inputId, deduped:true });
  // 受付IDのない再送は、それが最新の訂正である間だけ重複として扱う。
  expect(await correctInput(config,b.inputId,{ ...base, text:'Y' })).toMatchObject({ inputId:c.inputId, deduped:true });
  expect((await readCorrectionChains(config))[0].latest.id).toBe(c.inputId);
});

test('行動の文面の訂正は、本文の末尾に改行があっても、同じ受付IDの再送を同じ訂正として扱う', async () => {
  const { config } = await setup(); const action = await capture(config,{ ...base, kind:'action', text:'棚を買う' });
  const first = await correctInput(config,action.inputId,{ ...base, sourceEventId:'event-nl', text:'棚を2つ買う\n' });
  expect((await readInputs(config)).find(i => i.id === first.inputId)!.text).toBe('棚を2つ買う');
  // 受領記録の前に止まった後の再送。保存した訂正（改行を落とした形）と比べるので、別の内容として失敗し続けない。
  expect(await correctInput(config,action.inputId,{ ...base, sourceEventId:'event-nl', text:'棚を2つ買う\n' })).toMatchObject({ inputId:first.inputId, deduped:true });
  expect((await readCorrectionChains(config))[0].revisions).toHaveLength(1);
  await expect(correctInput(config,action.inputId,{ ...base, sourceEventId:'event-nl', text:'棚を3つ買う\n' })).rejects.toThrow('一致しません');
});
test('訂正履歴の上限は訂正を足すときに理由付きで断り、設定の上限を下げても既存の履歴は読める', async () => {
  const { config } = await setup(); const root = await capture(config,{ ...base, text:'あ'.repeat(900) });
  const first = await correctInput(config,root.inputId,{ ...base, text:'い'.repeat(900) });
  // 上限を下げた後も、既存の訂正履歴を読める（Vault全体の読取を止めない）。
  const lowered = { ...config, capture: { ...config.capture, maxInputChars: 200 } };
  expect((await readCorrectionChains(lowered))[0]!.latest.id).toBe(first.inputId);
  // 新しい訂正は上限を超えるので、送り直しても通らない理由として断る。
  await expect(correctInput(lowered,first.inputId,{ ...base, text:'う' })).rejects.toMatchObject({ reason:{ code:'correction-refused', cause:'history-limit' } });
  // 行動の文面の決まりに合わない訂正も、理由付きで断る。
  const action = await capture(config,{ ...base, kind:'action', text:'棚を買う' });
  await expect(correctInput(config,action.inputId,{ ...base, text:'1行目\n2行目' })).rejects.toMatchObject({ reason:{ code:'correction-refused', cause:'action-text' } });
});
