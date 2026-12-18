import { afterEach, expect, test } from 'vitest';
import { rm } from 'node:fs/promises';
import { workflowSetup } from './workflow-fixtures.js';
import { addProject, readProjects } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { hash } from '../src/storage.js';
import { setPerson } from '../src/people.js';
import { setProjectDefinition } from '../src/project-definition.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { readEffectiveInputs } from '../src/effective-inputs.js';
import { buildKeywordHints, dismissKeywordHint, keywordHintsPath, keywordTerms, readKeywordHintDismissals, readKeywordHints } from '../src/project-keyword-hints.js';

const roots: string[] = [];
afterEach(async () => Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))));

test('語は、カタカナ3文字以上・英数字3文字以上（文字を含む）・漢字2〜6文字の連なりで、URL・#タグ・伏せ字とよく出る語は除く', () => {
  const terms = (text: string) => [...keywordTerms(text).values()];
  expect(terms('Ｓｙｎｃｔｈｉｎｇの設定をサーバーで直した。2026年')).toEqual(['サーバー', 'Syncthing', '設定']);
  // 漢字の連なりは2〜6文字だけ。長い連なりは語にしない。数字だけ・2文字の英字は語にしない。ーだけは語にしない。
  expect(terms('東京都千代田区丸の内 ab 123 ーーー API')).toEqual(['API']);
  expect(terms('東京都千代田区で')).toEqual([]);
  // URL・#タグ・伏せ字・よく出る語は除く。同じ語は大文字小文字・全角半角をそろえて1つ（最初の書き方）。
  expect(terms('https://example.com/foo を見る #仕事 [伏せ字:APIキー] 確認 API api')).toEqual(['API']);
});

async function fixture() {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール', keywords: ['記録'] });
  await addProject(config, { id: 'garden', title: '家庭菜園' });
  await setPerson(config, { personId: 'tanaka', action: 'add', name: '田中さん', aliases: ['田中'], source: 'cli' });
  const day = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();
  const memo = (project: string | undefined, n: number, text: string) => capture(config, { source: 'cli', kind: 'memo', ...(project ? { project } : {}), occurredAt: day(n), receivedAt: day(n), text });
  // 手がかりのない集約ツールのメモ（名前もキーワードも出てこない）。
  await memo('hub', 1, 'Syncthingの受付が止まった。田中に聞く #仕事');
  await memo('hub', 2, 'Syncthingの同期フォルダーを見直す。受付の順番も');
  await memo('hub', 3, 'syncthing を入れ直したら受付が戻った。田中に伝える');
  await memo('hub', 4, 'Syncthing の競合ファイルを消す。同期が遅い');
  // 名前が出てくるメモは手がかりがあるので数えない。
  await memo('hub', 5, '集約ツールのSyncthing設定と受付');
  // 家庭菜園のメモにも「同期」が出る（ほかのプロジェクトでも出る語は候補にしない）。
  await memo('garden', 1, 'カレンダーの同期で水やりを忘れない');
  await memo('garden', 2, '同期した予定を見る');
  // 期間外・プロジェクトを決めていないメモは数えない。
  await memo('hub', 120, 'Syncthingの受付の古いメモ');
  await memo(undefined, 1, 'Syncthingの受付を見る');
  return { config, vault };
}

test('手がかりのないメモに繰り返し出る語を候補にし、人の名前・タグ・ほかのプロジェクトでも出る語は除く。HOMEと一覧に出し、候補にしない・加えるで消える', async () => {
  const { config, vault } = await fixture();
  await rebuildDashboard(config);
  let hints = (await readKeywordHints(vault))!;
  expect(hints).toMatchObject({ window_days: 90, min_memos: 3 });
  expect(hints.projects).toEqual([{ project_id: 'hub', title: '集約ツール', hintless: 4, hints: [
    { term: 'Syncthing', memos: 4, others: 0, input_ids: expect.any(Array) },
    { term: '受付', memos: 3, others: 0, input_ids: expect.any(Array) },
  ] }]);
  expect(hints.projects[0]!.hints[0]!.input_ids).toHaveLength(4);
  // 一覧には本文を置かない。
  expect(await vault.read(keywordHintsPath)).not.toContain('止まった');
  const home = (await vault.read('HOME.md'))!;
  expect(home).toContain('## キーワードの候補');
  expect(home).toContain('[集約ツール](10_projects/hub/project.md)（手がかりのないメモ 4件）: Syncthing（4件）、受付（3件）');

  // 候補にしない（書き方が違っても同じ語）。同じ語をもう一度選んでも記録は増えない。
  const dismissed = await dismissKeywordHint(config, { projectId: 'hub', term: '受付', source: 'cli' });
  expect(dismissed).toMatchObject({ projectId: 'hub', deduped: false, dismissalId: expect.stringMatching(/^KHD-/) });
  expect(await dismissKeywordHint(config, { projectId: 'hub', term: '受付', source: 'cli' })).toMatchObject({ deduped: true, dismissalId: dismissed.dismissalId });
  expect((await readKeywordHintDismissals(vault)).records).toHaveLength(1);
  hints = (await readKeywordHints(vault))!;
  expect(hints.projects[0]!.hints.map(h => h.term)).toEqual(['Syncthing']);
  await expect(dismissKeywordHint(config, { projectId: 'nope', term: 'x', source: 'cli' })).rejects.toThrow('プロジェクトが見つかりません');

  // 加えると（定義の変更）、キーワードになった語は候補に出ず、その語のあるメモは手がかりのあるメモになる。
  const definition = hash((await vault.read('10_projects/hub/project.md'))!);
  await setProjectDefinition(config, { projectId: 'hub', expectedHash: definition, title: '集約ツール', aliases: [], keywords: ['記録', 'Syncthing'], source: 'cli' });
  await rebuildDashboard(config);
  expect((await readKeywordHints(vault))!.projects).toEqual([]);
  expect(await vault.read('HOME.md')).not.toContain('## キーワードの候補');
}, 60_000);

test('ほかのプロジェクトのメモでの件数が自分の半分以上の語は候補にしない', async () => {
  const { config, vault } = await fixture();
  // 家庭菜園のメモに「Syncthing」が2件出ると、集約ツールの4件の半分以上になる。
  for (const n of [6, 7]) await capture(config, { source: 'cli', kind: 'memo', project: 'garden', occurredAt: new Date(Date.now() - n * 86_400_000).toISOString(), text: 'Syncthingで写真を送る' });
  const hints = buildKeywordHints(config, { projects: await readProjects(config), effective: await readEffectiveInputs(config), people: [], dismissals: [] });
  expect(hints.projects[0]!.hints.map(h => [h.term, h.others])).toEqual([['受付', 0]]);
  // 人の名前を登録していなければ、名前も語になりうる（登録した人の名前は除く）。
  expect(buildKeywordHints(config, { projects: await readProjects(config), effective: await readEffectiveInputs(config), people: [{ name: '田中さん', aliases: ['田中'] }], dismissals: [] }).projects[0]!.hints.map(h => h.term)).not.toContain('田中');
  void vault;
}, 60_000);
