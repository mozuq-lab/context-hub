import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, test } from 'vitest';
import { defaultConfig, loadConfig, validateConfig } from '../src/config.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function written() {
  const root = await mkdtemp(join(tmpdir(), 'ctx-config-')); roots.push(root);
  const file = join(root, 'config.json');
  await writeFile(file, JSON.stringify(defaultConfig(join(root, 'vault'), join(root, 'state'))));
  return file;
}
describe('整理モデルのthinking設定', () => {
  test('既知の水準だけを受け付け、未指定を許す', () => {
    const base = defaultConfig('/tmp/ctx-vault', '/tmp/ctx-state');
    expect(validateConfig(base).organize.llm.thinking).toBeUndefined();
    for (const level of ['off', 'minimal', 'low', 'medium', 'high']) {
      expect(validateConfig({ ...base, organize: { ...base.organize, llm: { ...base.organize.llm, thinking: level } } }).organize.llm.thinking).toBe(level);
    }
    for (const level of ['max', 'xhigh', 'adaptive', '', 'LOW']) {
      expect(() => validateConfig({ ...base, organize: { ...base.organize, llm: { ...base.organize.llm, thinking: level } } })).toThrow();
    }
  });
  test('読み込み時の上書きでthinkingだけを差し込める', async () => {
    const file = await written();
    expect((await loadConfig(file)).organize.llm.thinking).toBeUndefined();
    const loaded = await loadConfig(file, { organize: { llm: { thinking: 'low' } } });
    expect(loaded.organize.llm.thinking).toBe('low');
    expect(loaded.organize.llm.provider).toBe('mock');
    expect(loaded.organize.maxItemsPerRun).toBe(20);
  });
});
describe('廃止したlockStaleSec', () => {
  test('既定値に含めず、旧設定に残っていても読み込める', () => {
    const base = defaultConfig('/tmp/ctx-vault', '/tmp/ctx-state');
    expect('lockStaleSec' in base.organize).toBe(false);
    expect(() => validateConfig({ ...base, organize: { ...base.organize, lockStaleSec: 3600 } })).not.toThrow();
  });
});
test('Discord連携があった版の設定（許可した送信者・返信の文字数）が残っていても読み込め、既定値には含めない', () => {
  const base = defaultConfig('/tmp/ctx-vault', '/tmp/ctx-state');
  expect('allowedSenderIds' in base.capture).toBe(false); expect('discordMaxChars' in base.retrieve).toBe(false);
  expect(() => validateConfig({ ...base, capture: { ...base.capture, allowedSenderIds: ['100000000000000001'] }, retrieve: { ...base.retrieve, discordMaxChars: 1900 } })).not.toThrow();
});
describe('policyの部分指定', () => {
  test('reviewDaysだけを書いた設定でも読み込め、projectRootsは既定の空になる', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ctx-config-')); roots.push(root);
    const file = join(root, 'config.json');
    await writeFile(file, JSON.stringify({ vaultPath: join(root, 'vault'), statePath: join(root, 'state'), policy: { reviewDays: 30 } }));
    const loaded = await loadConfig(file);
    expect(loaded.policy).toEqual({ projectRoots: [], reviewDays: 30 });
  });
  test('projectRootsだけを書いた設定はそのまま読み込む', async () => {
    const root = await mkdtemp(join(tmpdir(), 'ctx-config-')); roots.push(root);
    const file = join(root, 'config.json');
    await writeFile(file, JSON.stringify({ vaultPath: join(root, 'vault'), statePath: join(root, 'state'), policy: { projectRoots: [{ path: '/tmp/work', projectId: 'demo' }] } }));
    const loaded = await loadConfig(file);
    expect(loaded.policy).toEqual({ projectRoots: [{ path: '/tmp/work', projectId: 'demo' }] });
  });
});
test('設定ファイルがオブジェクトでない・statePathが文字列でないときは、型の例外ではなく案内を出す', async () => {
  const file = await written();
  for (const [content, message] of [['null', 'オブジェクト'], ['[1]', 'オブジェクト'], [JSON.stringify({ vaultPath: '/tmp/ctx-vault', statePath: 5 }), 'statePath']] as const) {
    await writeFile(file, content);
    await expect(loadConfig(file)).rejects.toThrow(message);
  }
});
