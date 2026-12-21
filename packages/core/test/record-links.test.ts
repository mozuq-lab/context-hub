import { afterEach, expect, test } from 'vitest';
import { rm, stat } from 'node:fs/promises';
import { join } from 'node:path';
import { workflowSetup } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { correctInput } from '../src/corrections.js';
import { setPerson } from '../src/people.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { doctor } from '../src/doctor.js';
import { linkIdOf, linkKey, linksReport, parseLinks, recordLinksListSchema, recordLinksPath } from '../src/record-links.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));

test('[[ ]] は表示名・見出し付きも拾い、埋め込み・コード・インラインコード・空の先は拾わない', () => {
  expect(parseLinks('前の[[IN-01JABCDEFGHJKMNPQRSTVWXYZ9]]と[[集約ツール|ツール]]、[[佐藤さん#話したこと]]、[[ 集約ツール #節 | 別名 ]]')).toEqual([
    { target: 'IN-01JABCDEFGHJKMNPQRSTVWXYZ9' }, { target: '集約ツール', alias: 'ツール' }, { target: '佐藤さん', heading: '話したこと' }, { target: '集約ツール', heading: '節', alias: '別名' },
  ]);
  expect(parseLinks('![[画像.png]] `[[コード]]`\n```\n[[フェンス]]\n```\n[[  ]] [[a\nb]] [[集約ツール]] [[集約ツール]]')).toEqual([{ target: '集約ツール' }]);
  expect(parseLinks('[[[[入れ子]]]]')).toEqual([{ target: '入れ子' }]);
  expect(linkKey('  ＡＢＣ　ツール ')).toBe('abc ツール');
  expect(linkIdOf('00_inbox/2026-10-30_IN-01JABCDEFGHJKMNPQRSTVWXYZ9.md')).toEqual({ kind: 'input', id: 'IN-01JABCDEFGHJKMNPQRSTVWXYZ9' });
  expect(linkIdOf('IDEA-01JABCDEFGHJKMNPQRSTVWXYZ9')).toEqual({ kind: 'idea', id: 'IDEA-01JABCDEFGHJKMNPQRSTVWXYZ9' });
  expect(linkIdOf('IN-123')).toBeUndefined();
});

test('リンクを記録・プロジェクト・人へ解決して一覧に書き、逆リンクを引ける。名前が重なれば決めず、訂正後の本文で拾う', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール', aliases: ['ハブ'] });
  await addProject(config, { id: 'sato-project', title: '佐藤' });
  await setPerson(config, { personId: 'sato', action: 'add', name: '佐藤', aliases: ['佐藤さん'], source: 'cli' });
  const first = await capture(config, { source: 'cli', sourceEventId: 'm1', occurredAt: '2026-10-01T00:00:00Z', project: 'hub', text: '同期の設計を考えた' });
  const second = await capture(config, { source: 'cli', sourceEventId: 'm2', occurredAt: '2026-10-02T00:00:00Z', text: `[[${first.inputId}]] の続き。[[ＨＵＢ]]と[[佐藤さん]]に話す。[[佐藤]]は重なる。[[未登録の人]] [[未登録の人#見出し]] [[${first.inputId}|前のメモ]]` });
  await rebuildDashboard(config);
  const list = recordLinksListSchema.parse(JSON.parse((await vault.read(recordLinksPath))!));
  expect(list.links).toEqual([
    { from: second.inputId, kind: 'input', id: first.inputId, text: first.inputId },
    { from: second.inputId, kind: 'project', id: 'hub', text: 'ＨＵＢ' },
    { from: second.inputId, kind: 'person', id: 'sato', text: '佐藤さん' },
  ]);
  expect(list.unresolved).toEqual([{ from: second.inputId, text: '佐藤', reason: 'ambiguous' }, { from: second.inputId, text: '未登録の人', reason: 'missing' }]);
  // 内容が同じなら書き直さない。
  const before = (await stat(join(config.vaultPath, recordLinksPath))).mtimeMs;
  await new Promise(r => setTimeout(r, 20));
  await rebuildDashboard(config);
  expect((await stat(join(config.vaultPath, recordLinksPath))).mtimeMs).toBe(before);

  const report = await linksReport(config, first.inputId);
  expect(report).toContain('この記録を [[ ]] で指しているメモ（1件）');
  expect(report).toContain(second.inputId);
  expect(await linksReport(config, 'person:sato')).toContain('この人を [[ ]] で指しているメモ（1件）');
  // 登録のないプロジェクト・人のIDは、0件ではなく見つからないと示す。
  expect(await linksReport(config, 'project:nothing')).toContain('見つかりません');
  expect(await linksReport(config, 'person:nobody')).toContain('見つかりません');
  expect(await linksReport(config, '佐藤')).toContain('2つ以上の先に当たります');
  expect(await linksReport(config, undefined, { unresolved: true })).toContain('[[未登録の人]] — 見つからない');
  expect(JSON.stringify(await doctor(config))).toContain('メモの [[ ]] リンクで解決できないもの 2件（うち名前が2つ以上に当たるもの 1件）');

  // 訂正の本文で拾い直す（訂正のIDへのリンクは元の記録を指す）。
  const fixed = await correctInput(config, second.inputId, { source: 'cli', occurredAt: '2026-10-02T01:00:00Z', text: `[[${first.inputId}]] だけ` });
  await capture(config, { source: 'cli', sourceEventId: 'm3', occurredAt: '2026-10-03T00:00:00Z', text: `[[${fixed.inputId}]]` });
  await rebuildDashboard(config);
  const after = recordLinksListSchema.parse(JSON.parse((await vault.read(recordLinksPath))!));
  expect(after.links.map(l => [l.from === second.inputId ? 'second' : 'third', l.kind, l.id === first.inputId ? 'first' : l.id === second.inputId ? 'second' : l.id])).toEqual([['second', 'input', 'first'], ['third', 'input', 'second']]);
  expect(after.unresolved).toEqual([]);
});
