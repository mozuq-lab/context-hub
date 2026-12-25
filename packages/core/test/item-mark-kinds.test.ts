import { afterEach, expect, test } from 'vitest';
import { readdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { workflowSetup } from './workflow-fixtures.js';
import { addProject } from '../src/projects.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { doctor } from '../src/doctor.js';
import { itemMarkKinds, itemMarkOrder } from '../src/item-mark-kinds.js';
import { takenOverRecordIds, takeOverEvent } from '../src/item-schedules.js';
const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));

/** 項目に結び付く記録の置き場のうち、印ではないもの（定例の回・「そのまま」・完了と解決・読み直し）。 */
const notMarks = ['90_system/item-occurrences', '90_system/item-round-keeps', '90_system/item-resolutions', '90_system/item-rereads'];

test('項目の印の置き場はすべて定義表にあり、種類・接頭辞・置き場が重ならない', async () => {
  const src = join(import.meta.dirname, '../src');
  const dirs = new Set<string>();
  for (const name of await readdir(src)) {
    if (!name.endsWith('.ts')) continue;
    for (const m of (await readFile(join(src, name), 'utf8')).matchAll(/'(90_system\/item-[a-z-]+)'/g)) dirs.add(m[1]!);
  }
  const tabled = itemMarkKinds.map(k => k.path(`${k.prefix}-X`).replace(/\/[^/]+$/, ''));
  expect([...dirs].filter(d => !notMarks.includes(d)).sort()).toEqual([...tabled].sort());
  expect(new Set(itemMarkKinds.map(k => k.kind)).size).toBe(itemMarkKinds.length);
  expect(new Set(itemMarkKinds.map(k => k.prefix)).size).toBe(itemMarkKinds.length);
  expect(new Set(tabled).size).toBe(itemMarkKinds.length);
  for (const k of itemMarkKinds) expect(itemMarkOrder(k).slice(-3)).toEqual(['source', 'source_event_id', 'created_at']);
});

test('「やることに確定」で行動へ写す印は、元の記録を引き取り済みとして見分けられる', () => {
  // 見分けられないと、同じ本文の行が出直したときに、引き取った後の古い印がその行にも付く。選択肢だけは行動へ写さない。
  const missing = itemMarkKinds.filter(k => k.kind !== 'options' && !takenOverRecordIds([{ source_event_id: takeOverEvent('IN-01ARZ3NDEKTSV4RRFFQ69G5FAV', `${k.prefix}-01ARZ3NDEKTSV4RRFFQ69G5FAV`) }]).size);
  expect(missing.map(k => k.kind)).toEqual([]);
});

test('どの印の不正な記録も、doctorとHOMEに印の名前で示す', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  const paths = itemMarkKinds.map(k => k.path(`${k.prefix}-01ARZ3NDEKTSV4RRFFQ69G5FAV`));
  for (const path of paths) await vault.write(path, '{');
  const issues = (await doctor(config)).issues.join('\n');
  for (const [i, k] of itemMarkKinds.entries()) expect(issues).toContain(`${k.label}の記録が不正です: ${paths[i]}`);
  await rebuildDashboard(config, { now: new Date('2026-12-14T03:00:00Z') });
  const home = (await vault.read('HOME.md')) ?? '';
  for (const [i, k] of itemMarkKinds.entries()) expect(home).toContain(`- [${k.label}の記録が不正です](${paths[i]})`);
});
