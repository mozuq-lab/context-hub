import { rm } from 'node:fs/promises';
import { afterEach, expect, test } from 'vitest';
import { capture, readInputs } from '../src/capture.js';
import { buildDigest } from '../src/digest.js';
import { buildHistory } from '../src/history.js';
import { MockLlm } from '../src/llm.js';
import { organize } from '../src/organize.js';
import { setProjectCurrent } from '../src/project-current.js';
import { addProject } from '../src/projects.js';
import { resume } from '../src/retrieve.js';
import { rebuildNow } from '../src/views.js';
import { workflowSetup } from './workflow-fixtures.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(path => rm(path, { recursive: true, force: true }))));

const wind = '風車の羽根を組み立てた。', ship = '帆船の帆を張った。';
const windQuestion = '風車の色をどうするか。', shipQuestion = '帆船をどこに飾るか。';
const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
const section = (text: string, title: string) => text.split(`# ${title}\n`)[1]?.split('\n# ')[0];

type Line = [text: string, projects: string[], quote?: string];
async function setup(notDoing: string[] = []) {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'wind', title: '風車', not_doing: notDoing });
  await addProject(config, { id: 'ship', title: '帆船' });
  async function report(current: Line[], open: Line[] = [], options: { project?: string; days?: number; sameLine?: Line } = {}) {
    const text = ['## 現在地', ...current.map(([line]) => '- [確認済み] ' + line), '## 未解決', ...open.map(([line]) => '- ' + line)].join('\n');
    const at = ago(options.days ?? 1);
    const saved = await capture(config, { kind: 'work-summary', source: 'file', tool: 'codex', project: options.project, text, occurredAt: at, receivedAt: at });
    const segments = [...current, ...open].map(([line, project_candidates, quote = line], part) => ({
      part, quote, project_candidates, role: part < current.length ? 'observation' : 'question_candidate',
    }));
    if (options.sameLine) {
      const [quote, project_candidates] = options.sameLine;
      segments.push({ part: 0, role: 'observation', quote, project_candidates });
    }
    const response = { category: 'unclassified', summary: '展示会の週報', project_candidates: ['wind', 'ship'].map(id => ({ id, confidence: 1 })),
      next_action_suggestions: [], extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null, segments };
    expect((await organize(config, new MockLlm([JSON.stringify(response)]))).failed).toBe(0);
    return saved.inputId;
  }
  const now = async (id: string) => (await vault.read(`10_projects/${id}/NOW.md`))!;
  return { config, report, now };
}

test('週報1件を両方に関連付けても、現在地と問いはそれぞれの話題だけをNOWと再開時に示す', async () => {
  const { config, report, now } = await setup();
  const id = await report([[wind, ['wind']], [ship, ['ship']]], [[windQuestion, ['wind']], [shipQuestion, ['ship']]]);
  expect((await readInputs(config)).map(i => i.id)).toEqual([id]);
  for (const [project, mine, other, question, elsewhere] of [['wind', wind, ship, windQuestion, shipQuestion], ['ship', ship, wind, shipQuestion, windQuestion]] as const) {
    for (const text of [await now(project), await resume(config, project)]) {
      expect(section(text, '未解決')).toContain(question);
      expect(section(text, '未解決')).not.toContain(elsewhere);
      expect(section(text, '現在地')).toContain(mine);
      expect(section(text, '現在地')).toContain(id);
      expect(section(text, '現在地')).not.toContain(other);
    }
  }
});

test('対象の実績がない新しい週報では前の実績と出典を残す。問いの所属で実績を補わない', async () => {
  const { config, report, now } = await setup();
  const previous = await report([[wind, ['wind']]], [], { days: 9 });
  await report([[ship, ['ship']]], [[windQuestion, ['wind']]]);
  await rebuildNow(config, 'wind');
  const text = await now('wind');
  expect(section(text, '未解決')).toContain(windQuestion);
  expect(section(text, '現在地')).toContain(wind);
  expect(section(text, '現在地')).toContain(previous);
  expect(section(text, '現在地')).not.toContain(ship);
  const history = await buildHistory(config, 'wind');
  expect(history).not.toContain('外れた: ' + wind);
  expect(history).not.toContain('追加: ' + ship);
  const digest = await buildDigest(config);
  expect(digest).not.toContain('外れた: ' + wind);
  expect(digest.match(/^  - 追加: 帆船の帆を張った。$/gm)).toHaveLength(1);
});

test('引用が短くても確認済みの原行を残し、所属不明と複数候補はどちらにも加えない', async () => {
  const { report, now } = await setup();
  const unknown = '材料を調達した。', ambiguous = '試作を済ませた。';
  await report([[wind, ['wind'], '羽根を組み立てた'], [unknown, []], [ambiguous, ['wind', 'ship']]]);
  expect(section(await now('wind'), '現在地')).toContain(wind);
  for (const id of ['wind', 'ship']) {
    const current = section(await now(id), '現在地');
    expect(current).not.toContain(unknown);
    expect(current).not.toContain(ambiguous);
  }
  expect(section(await now('ship'), '現在地')).not.toContain(wind);
});

test('本人が指定した所属は候補に優先し、本人が書いた現在地も保持する', async () => {
  const { config, report, now } = await setup();
  await setProjectCurrent(config, { projectId: 'wind', text: '模型を製作中', base: null, writtenAt: ago(2), source: 'cli' });
  await report([[wind, ['ship']]], [], { project: 'wind' });
  const current = section(await now('wind'), '現在地');
  expect(current).toContain('模型を製作中');
  expect(current).toContain('その後の報告: ' + wind);
  expect(section(await now('ship'), '現在地')).not.toContain(wind);
});

test('やらないことは提案を抑えても、本人が所属を指定した確認済みの実績は隠さない', async () => {
  const { config, report, now } = await setup(['塗装']);
  const fact = '塗装はしないと決めた。', question = '塗装をいつ始めるか。';
  await report([[wind, ['wind']]], [], { days: 2 });
  await report([[fact, ['wind']]], [[question, ['wind']]], { project: 'wind' });
  for (const text of [await now('wind'), await resume(config, 'wind')]) {
    expect(section(text, '現在地')).toContain(fact);
    expect(section(text, '現在地')).not.toContain(wind);
    expect(section(text, '未解決')).not.toContain(question);
  }
  expect(section(await now('ship'), '現在地')).not.toContain(fact);
});

test('同じ原行から別々の実績を引用した場合も、所属が割れた行を丸ごと配らない', async () => {
  const { report, now } = await setup();
  const mixed = wind + ship;
  await report([[mixed, ['wind'], wind]], [], { sameLine: [ship, ['ship']] });
  for (const id of ['wind', 'ship']) expect(section(await now(id), '現在地')).not.toContain(mixed);
});

test('位置を持たない旧形式でも、所属が一つの報告を複数候補の報告で置き換えない', async () => {
  const { config, now } = await setup();
  for (const [text, projects, days] of [[wind, ['wind'], 2], ['試作を済ませた。', ['wind', 'ship'], 1]] as const) {
    const at = ago(days);
    await capture(config, { kind: 'work-summary', source: 'file', tool: 'codex', text: '## 現在地\n- [確認済み] ' + text, occurredAt: at, receivedAt: at });
    const response = { category: 'unclassified', summary: '展示会の週報', project_candidates: projects.map(id => ({ id, confidence: 1 })),
      next_action_suggestions: [], extracted: { current: [{ text, status: 'confirmed' }], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null };
    expect((await organize(config, new MockLlm([JSON.stringify(response)]))).failed).toBe(0);
  }
  expect(section(await now('wind'), '現在地')).toContain(wind);
  expect(section(await now('ship'), '現在地')).not.toContain('試作を済ませた。');
  expect(section(await now('wind'), '未解決')).not.toContain(wind);
});
