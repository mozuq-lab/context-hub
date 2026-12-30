import { afterEach, describe, expect, test } from 'vitest';
import { mkdtemp, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defaultConfig } from '../src/config.js';
import { Vault, hash } from '../src/storage.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm, buildOrganizePrompt } from '../src/llm.js';
import { PromptTooLargeError } from '../src/infer.js';
import { correctInput } from '../src/corrections.js';
import { addProject, readProjects } from '../src/projects.js';
import { decideProject, listProjectCandidates, pendingProposalRefs, type ProjectCandidate } from '../src/project-proposals.js';
import { readCorrectionChains } from '../src/corrections.js';
import { PROPOSAL_GROUP_MAX, RELATED_TITLE_SIMILARITY, groupProposals, relatedProposals, similarToProject, titleSimilarity } from '../src/project-proposal-groups.js';
import { readReviewCandidates } from '../src/candidate-review.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { rebuildDigest } from '../src/digest.js';
import { doctor } from '../src/doctor.js';
import { parseIntake } from '../src/intake-format.js';
import { ingest } from '../src/intake.js';
import type { HubConfig, OrganizeResult } from '../src/types.js';

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))); });
async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'ctx-proposal-groups-')); roots.push(root);
  const config = defaultConfig(join(root, 'vault'), join(root, 'state')), vault = new Vault(config); await vault.init();
  return { config, vault };
}
const proposing = (title: string, aliases: string[] = []): OrganizeResult => ({ category: 'unclassified', summary: `${title}のメモ`, project_candidates: [], next_action_suggestions: [], extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null, project_proposal: { title, aliases, keywords: [], rationale: `${title}の取り組みが書かれている` } });
/** プロジェクト案の付いたメモを1件ずつ、発生日時の順に整理する。 */
async function propose(config: HubConfig, titles: (string | [string, string[]])[]): Promise<void> {
  for (const [i, entry] of titles.entries()) {
    const [title, aliases] = typeof entry === 'string' ? [entry, []] : entry;
    await capture(config, { source: 'cli', occurredAt: `2026-10-0${i + 1}T10:00:00Z`, text: `${title}について考えた` });
    await organize(config, new MockLlm([proposing(title, aliases)]));
  }
}
const byTitle = async (config: HubConfig) => new Map((await listProjectCandidates(config)).map(c => [c.proposal.title, c]));
const cover = (c: ProjectCandidate) => ({ candidateId: c.candidateId, expectedHash: c.candidateHash });
const request = (c: ProjectCandidate, action: 'approve' | 'reject', covers?: { candidateId: string; expectedHash: string }[]) => ({ candidateId: c.candidateId, expectedHash: c.candidateHash, confirmationToken: c.confirmationToken, action, source: 'quickadd', sourceEventId: `REQ-${action === 'approve' ? 'a' : 'b'}${c.candidateId.slice(-31)}`, confirmed: true as const, ...(covers ? { covers } : {}) });
const names = (title: string, aliases: string[] = []) => ({ title, aliases });
const papr = (c: ProjectCandidate) => `90_system/project-approvals/PAPR-${c.candidateId.slice(5)}.json`;

describe('同じ対象を指すプロジェクト案の判定', () => {
  test('名前・別名が一致するか、4文字以上の名前がもう一方の名前に含まれる案を同じ対象と見なす', () => {
    expect(relatedProposals(names('家庭菜園'), names('ベランダ栽培', ['家庭菜園']))).toBe(true);
    expect(relatedProposals(names('家庭菜園'), names('家庭菜園の水やり自動化'))).toBe(true);
    expect(relatedProposals(names('家庭菜園の水やり自動化'), names('家庭菜園'))).toBe(true);
    // 全角・半角と大文字・小文字の違いは同じ名前として扱う。
    expect(relatedProposals(names('Ｇａｒｄｅｎ　Ｌｏｇ'), names('garden log 公開'))).toBe(true);
    // 短い語が含まれるだけではまとめない（一致すればまとめる）。
    expect(relatedProposals(names('菜園'), names('菜園の水やり'))).toBe(false);
    expect(relatedProposals(names('菜園'), names('栽培', ['菜園']))).toBe(true);
    expect(relatedProposals(names('家庭菜園'), names('読書記録'))).toBe(false);
  });

  test('別名は一致だけを見る（広い語の別名がほかの案の名前に含まれても、同じ対象と見なさない）', () => {
    expect(relatedProposals(names('確定申告', ['アプリ開発']), names('家計簿アプリ開発'))).toBe(false);
    expect(relatedProposals(names('ベランダ家庭菜園'), names('栽培記録', ['家庭菜園']))).toBe(false);
    expect(relatedProposals(names('栽培記録', ['ベランダ家庭菜園']), names('家庭菜園'))).toBe(false);
    expect(relatedProposals(names('確定申告', ['アプリ開発']), names('家計簿', ['アプリ開発']))).toBe(true);
  });

  test('キーワードの大半が同じで名前も似ている案を、同じ対象と見なす', () => {
    const keyed = (title: string, keywords: string[], aliases: string[] = []) => ({ title, aliases, keywords });
    // 名前が1語だけ違い、キーワードが同じ案（同じ話のメモから別々にできた案）。
    expect(relatedProposals(keyed('献立を決める相談アプリ', ['献立', '相談', '数タップ']), keyed('献立を決める独立アプリ', ['献立', '相談', '数タップ']))).toBe(true);
    // キーワードは全角・半角と大文字・小文字の違いを区別しない。片方にだけある語が少しあってもよい。
    expect(relatedProposals(keyed('献立を決める相談アプリ', ['Menu', '相談', '数タップ']), keyed('献立を決める独立アプリ', ['ｍｅｎｕ', '相談', '数タップ', '買い物']))).toBe(true);
    // 共通のキーワードが1つだけ、または全体の6割に満たない案はまとめない。
    expect(relatedProposals(keyed('献立を決める相談アプリ', ['献立']), keyed('献立を決める独立アプリ', ['献立']))).toBe(false);
    expect(relatedProposals(keyed('英語学習アプリ', ['英語', '学習', 'アプリ']), keyed('中国語学習アプリ', ['中国語', '学習', 'アプリ']))).toBe(false);
    // キーワードが同じでも、名前が似ていない案はまとめない。
    expect(relatedProposals(keyed('献立を決める相談アプリ', ['献立', '相談', '数タップ']), keyed('週末の作り置き', ['献立', '相談', '数タップ']))).toBe(false);
    // 名前が似ているだけの案はまとめない。
    expect(relatedProposals(keyed('献立を決める相談アプリ', ['献立', '相談']), keyed('献立を決める独立アプリ', ['買い物', '在庫']))).toBe(false);
    // キーワードを渡さない比較は、名前と別名だけで決まる。
    expect(relatedProposals(names('献立を決める相談アプリ'), names('献立を決める独立アプリ'))).toBe(false);
    expect(titleSimilarity('献立を決める相談アプリ', '献立を決める独立アプリ')).toBeGreaterThanOrEqual(RELATED_TITLE_SIMILARITY);
    expect(titleSimilarity('献立', '献立')).toBe(1);
    expect(titleSimilarity('菜', '菜')).toBe(0);
  });

  test('名前の型が同じ別の取り組みは、キーワードの大半が同じでも同じ対象と見なさない', () => {
    const keyed = (title: string, keywords: string[]) => ({ title, aliases: [], keywords });
    // 片方にしかないキーワードが、その案の名前に含まれている（名前の違いが、その案を特徴づける語）。
    expect(relatedProposals(keyed('英語学習アプリ', ['英語', '学習', 'アプリ', '語学']), keyed('中国語学習アプリ', ['中国語', '学習', 'アプリ', '語学']))).toBe(false);
    expect(relatedProposals(keyed('Project Alpha', ['Alpha', '開発', '企画', '設計']), keyed('Project Beta', ['beta', '開発', '企画', '設計']))).toBe(false);
    expect(relatedProposals(keyed('英語の勉強', ['英語', '勉強', '独学', '教材']), keyed('数学の勉強', ['数学', '勉強', '独学', '教材']))).toBe(false);
    // 片方の案にだけ特徴づける語があるときも同じ。
    expect(relatedProposals(keyed('A社向けの提案書', ['提案書', '営業', '見積もり', 'A社']), keyed('B社向けの提案書', ['提案書', '営業', '見積もり']))).toBe(false);
    // 名前に含まれる数字の並びが違う（年・回・版の違い）。全角の数字も同じに扱う。
    expect(relatedProposals(keyed('確定申告2025', ['確定申告', '税金']), keyed('確定申告2026', ['確定申告', '税金']))).toBe(false);
    expect(relatedProposals(keyed('読書会 第3回の準備', ['読書会', '準備']), keyed('読書会 第４回の準備', ['読書会', '準備']))).toBe(false);
    expect(relatedProposals(keyed('確定申告2026の準備', ['確定申告', '税金']), keyed('確定申告２０２６の用意', ['確定申告', '税金']))).toBe(true);
    // 片方にしかないキーワードが名前に含まれていなければ、言い回しの違いとして同じ対象と見なす。
    expect(relatedProposals(keyed('献立を決める相談アプリ', ['献立', '料理', 'アプリ', '家事']), keyed('献立を決める独立アプリ', ['献立', '料理', 'アプリ', '夕食']))).toBe(true);
  });

  test('既にあるプロジェクトと似ているかは、案どうしをまとめる判定よりゆるく見る（知らせるだけなので）', () => {
    const keyed = (title: string, keywords: string[] = [], aliases: string[] = []) => ({ title, aliases, keywords });
    // キーワードのないプロジェクトでも、名前が似ていれば知らせる。
    expect(similarToProject(keyed('献立を決める独立アプリ', ['献立', '相談']), keyed('献立を決める相談アプリ'))).toBe(true);
    // 案のキーワードの大半がプロジェクトのキーワードにあれば、プロジェクトのキーワードが多くても、名前が違っても知らせる。
    const many = ['献立', '料理', 'アプリ', '夕食', '買い物', '在庫', '家事', '時短', '記録'];
    expect(similarToProject(keyed('夕食を考える仕組み', ['献立', '料理', '夕食', '家事', '時短']), keyed('ごはん相談', many))).toBe(true);
    expect(similarToProject(keyed('夕食を考える仕組み', ['献立', '旅行', '読書']), keyed('ごはん相談', many))).toBe(false);
    // 短い名前のプロジェクトも、案の名前に含まれていれば知らせる。英数字だけの名前は3文字から。
    expect(similarToProject(keyed('家計簿の見直し'), keyed('家計簿'))).toBe(true);
    expect(similarToProject(keyed('英語の勉強'), keyed('英語'))).toBe(true);
    expect(similarToProject(keyed('CRM移行'), keyed('CRM'))).toBe(true);
    expect(similarToProject(keyed('AIエージェント調査'), keyed('AI'))).toBe(false);
    expect(similarToProject(keyed('木の手入れ'), keyed('木'))).toBe(false);
    // プロジェクトの別名とも、同じように比べる（統合先が引き継いだ名前を含む）。
    expect(similarToProject(keyed('コンテキストハブ改善'), keyed('ContextHub', [], ['コンテキストハブ']))).toBe(true);
    // まとめる判定では別の取り組みとする型の同じ名前も、知らせはする。
    expect(relatedProposals(keyed('英語学習アプリ', ['英語', '学習', 'アプリ', '語学']), keyed('中国語学習アプリ', ['中国語', '学習', 'アプリ', '語学']))).toBe(false);
    expect(similarToProject(keyed('英語学習アプリ', ['英語', '学習', 'アプリ', '語学']), keyed('中国語学習アプリ', ['中国語', '学習', 'アプリ', '語学']))).toBe(true);
    // 名前もキーワードも似ていないプロジェクトは知らせない。
    expect(similarToProject(keyed('読書会の準備', ['読書', '本']), keyed('引越しの準備', ['引越し', '住所']))).toBe(false);
    expect(similarToProject(keyed('読書記録', ['読書']), keyed('家庭菜園', ['野菜', '読書']))).toBe(false);
  });

  const item = (id: string, title: string, generatedAt: string, aliases: string[] = []) => ({ id, proposal: names(title, aliases), generatedAt });
  const shape = (groups: ReturnType<typeof groupProposals<ReturnType<typeof item>>>) => groups.map(g => [g.representative.id, g.duplicates.map(d => d.id)]);

  test('ほかの案と最も多く重なる案（同数なら短い名前、古い案）を代表にし、代表と重なる案を1組にまとめる', () => {
    const groups = groupProposals([
      item('a', '家庭菜園の水やり自動化', '2026-10-01T00:00:00Z'), item('b', '読書記録', '2026-10-02T00:00:00Z'),
      item('c', '家庭菜園', '2026-10-03T00:00:00Z'), item('d', 'ベランダ家庭菜園', '2026-10-04T00:00:00Z'),
    ]);
    expect(shape(groups)).toEqual([['c', ['a', 'd']], ['b', []]]);
    // 2件の組は、名前の短い案を代表にする。同じ長さなら古い案。
    expect(groupProposals([item('x', '家庭菜園の記録', '2026-10-01T00:00:00Z'), item('y', '家庭菜園', '2026-10-02T00:00:00Z')])[0]!.representative.id).toBe('y');
    expect(groupProposals([item('x', '家庭菜園', '2026-10-02T00:00:00Z'), item('y', '家庭菜園', '2026-10-01T00:00:00Z')])[0]!.representative.id).toBe('y');
  });

  test('代表と直接は重ならない案を、ほかの案を介してまとめない', () => {
    // p-q-r-s と順に重なる案。qを代表にするとsはqと重ならないので、同じ組に入れない。
    const chain = [
      item('p', '旅行の計画', '2026-10-01T00:00:00Z'), item('q', '夏の旅行', '2026-10-02T00:00:00Z', ['旅行の計画', '写真の整理']),
      item('r', '写真の整理', '2026-10-03T00:00:00Z', ['アルバム作り']), item('s', 'アルバム作り', '2026-10-04T00:00:00Z'),
    ];
    expect(shape(groupProposals(chain))).toEqual([['q', ['p', 'r']], ['s', []]]);
    // 並べる順が違っても同じ組になる。
    expect(shape(groupProposals([...chain].reverse()))).toEqual([['q', ['p', 'r']], ['s', []]]);
    // 広い語の別名を持つ案を介して、別の取り組みをまとめない。
    expect(shape(groupProposals([item('t', '確定申告', '2026-10-01T00:00:00Z', ['アプリ開発']), item('u', '家計簿アプリ開発', '2026-10-02T00:00:00Z'), item('v', '英語学習アプリ開発', '2026-10-03T00:00:00Z')]))).toEqual([['t', []], ['u', []], ['v', []]]);
  });

  test('代表は、名前の短さより、重なる案の数を先に見て選ぶ', () => {
    // 「家庭菜園の記録」は3件と重なる。名前がいちばん短い「菜園」は1件としか重ならない。
    const items = [
      item('l', '菜園', '2026-10-01T00:00:00Z', ['家庭菜園の記録']), item('a', '家庭菜園の記録', '2026-10-02T00:00:00Z'),
      item('b', '家庭菜園の記録と写真', '2026-10-03T00:00:00Z'), item('c', 'ベランダ家庭菜園の記録', '2026-10-04T00:00:00Z'),
    ];
    expect(shape(groupProposals(items))).toEqual([['a', ['l', 'b', 'c']]]);
  });

  test('組に入った案は、残りの案の重なりの数から除く。結果は渡す順に依存しない', () => {
    // 「写真の整理」は3件と重なるが、うち2件は「旅行」の組に入る。残るのは「写真」との重なりだけなので、名前の短い「写真」が代表になる。
    const items = [
      item('h', '旅行', '2026-10-01T00:00:00Z', ['e1', 'e2', 'e3']), item('a', '旅行A案', '2026-10-02T00:00:00Z', ['e1', 'f1']),
      item('b', '旅行B案', '2026-10-03T00:00:00Z', ['e2', 'f2']), item('c', '旅行C案', '2026-10-04T00:00:00Z', ['e3']),
      item('x', '写真の整理', '2026-10-05T00:00:00Z', ['f1', 'f2', 'g1']), item('y', '写真', '2026-10-06T00:00:00Z', ['g1']),
    ];
    const expected = [['h', ['a', 'b', 'c']], ['y', ['x']]];
    expect(shape(groupProposals(items))).toEqual(expected);
    // 決まった乱数で並べ替えても、同じ組になる。
    let seed = 7; const random = () => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    for (let round = 0; round < 30; round++) {
      const shuffled = [...items];
      for (let i = shuffled.length - 1; i > 0; i--) { const j = Math.floor(random() * (i + 1)); [shuffled[i], shuffled[j]] = [shuffled[j]!, shuffled[i]!]; }
      expect(shape(groupProposals(shuffled))).toEqual(expected);
    }
  });

  test('1組にまとめる案は上限までとし、残りは別の組にする', () => {
    const same = Array.from({ length: PROPOSAL_GROUP_MAX + 3 }, (_, i) => item(`i${String(i).padStart(2, '0')}`, '家庭菜園', new Date(Date.UTC(2026, 9, 1, i)).toISOString()));
    const groups = groupProposals(same);
    expect(groups.map(g => [g.representative.id, g.duplicates.length])).toEqual([['i00', PROPOSAL_GROUP_MAX], [`i${PROPOSAL_GROUP_MAX + 1}`, 1]]);
    // まとめるのは古い案から。
    expect(groups[0]!.duplicates.map(d => d.id)).toEqual(same.slice(1, PROPOSAL_GROUP_MAX + 1).map(d => d.id));
  });
});

describe('重複するプロジェクト案をまとめて確認する', () => {
  const titles = ['家庭菜園の水やり自動化', '読書記録', '家庭菜園', 'ベランダ家庭菜園'];

  test('確認待ちの一覧は、同じ対象の案を代表の1件にまとめ、まとめた案を示す', async () => {
    const { config } = await setup(); await propose(config, titles);
    const c = await byTitle(config);
    expect(c.get('家庭菜園')).toMatchObject({ status: 'pending', duplicates: [c.get('家庭菜園の水やり自動化')!.candidateId, c.get('ベランダ家庭菜園')!.candidateId] });
    expect(c.get('ベランダ家庭菜園')).toMatchObject({ status: 'pending', duplicateOf: c.get('家庭菜園')!.candidateId });
    expect(c.get('読書記録')!.duplicateOf).toBeUndefined();
    expect(c.get('読書記録')!.duplicates).toBeUndefined();
    const review = new Map((await readReviewCandidates(config)).map(i => [i.title, i]));
    expect(review.get('家庭菜園')).toMatchObject({ status: 'pending', duplicates: [c.get('家庭菜園の水やり自動化')!.candidateId, c.get('ベランダ家庭菜園')!.candidateId] });
    expect(review.get('家庭菜園の水やり自動化')).toMatchObject({ status: 'pending', duplicateOf: c.get('家庭菜園')!.candidateId });
    expect(review.get('読書記録')).not.toHaveProperty('duplicates');
    expect(review.get('読書記録')).not.toHaveProperty('duplicateOf');
  });

  test('名前が少し違いキーワードが同じ案も1件にまとめ、1回の判断でプロジェクトを1つだけ作る', async () => {
    const { config } = await setup(), keywords = ['献立', '相談', '数タップ'];
    for (const [i, title] of ['献立を決める相談アプリ', '献立を決める独立アプリ', '読書記録'].entries()) {
      await capture(config, { source: 'cli', occurredAt: `2026-10-0${i + 1}T10:00:00Z`, text: `${title}について考えた` });
      await organize(config, new MockLlm([{ ...proposing(title), project_proposal: { title, aliases: [], keywords: title === '読書記録' ? ['読書'] : keywords, rationale: `${title}の取り組みが書かれている` } }]));
    }
    // 同じ長さの名前なら古い案が代表になる。
    const c = await byTitle(config), lead = c.get('献立を決める相談アプリ')!, other = c.get('献立を決める独立アプリ')!;
    expect(lead).toMatchObject({ status: 'pending', duplicates: [other.candidateId] });
    expect(other).toMatchObject({ status: 'pending', duplicateOf: lead.candidateId });
    const review = new Map((await readReviewCandidates(config)).map(i => [i.title, i]));
    expect(review.get('献立を決める相談アプリ')).toMatchObject({ status: 'pending', duplicates: [other.candidateId] });
    expect(review.get('献立を決める独立アプリ')).toMatchObject({ status: 'pending', duplicateOf: lead.candidateId });
    expect(review.get('読書記録')).not.toHaveProperty('duplicateOf');
    await decideProject(config, request(lead, 'approve', [cover(other)]));
    expect(await readProjects(config)).toMatchObject([{ id: lead.projectId, title: '献立を決める相談アプリ' }]);
    expect((await byTitle(config)).get('献立を決める独立アプリ')).toMatchObject({ status: 'approved', coveredBy: lead.candidateId });
  });

  test('既にあるプロジェクトと似ている確認待ちの案に、似ているプロジェクトを添える', async () => {
    const { config, vault } = await setup(), keywords = ['献立', '相談', '数タップ'];
    await addProject(config, { id: 'kondate', title: '献立を決める相談アプリ', keywords });
    await addProject(config, { id: 'garden', title: '家庭菜園' });
    await addProject(config, { id: 'old-garden', title: '菜園の記録', merged_into: 'garden' });
    for (const [i, [title, words]] of ([['献立を決める独立アプリ', keywords], ['ベランダ家庭菜園', []], ['菜園の記録と写真', []], ['読書記録', ['読書']]] as [string, string[]][]).entries()) {
      await capture(config, { source: 'cli', occurredAt: `2026-10-0${i + 1}T10:00:00Z`, text: `${title}について考えた` });
      await organize(config, new MockLlm([{ ...proposing(title), project_proposal: { title, aliases: [], keywords: words, rationale: `${title}の取り組みが書かれている` } }]));
    }
    const review = new Map((await readReviewCandidates(config)).map(i => [i.title, i]));
    // 名前が少し違いキーワードが同じプロジェクトと、名前を含むプロジェクトを示す。採用はできる（確認待ちのまま）。
    expect(review.get('献立を決める独立アプリ')).toMatchObject({ status: 'pending', similarProjects: ['kondate'] });
    expect(review.get('ベランダ家庭菜園')).toMatchObject({ status: 'pending', similarProjects: ['garden'] });
    // 統合済みのプロジェクトは示さない（統合先が名前を引き継ぐ）。
    expect(review.get('菜園の記録と写真')).not.toHaveProperty('similarProjects');
    expect(review.get('読書記録')).not.toHaveProperty('similarProjects');
    await rebuildDashboard(config);
    const home = (await vault.read('HOME.md'))!;
    expect(home).toMatch(/- \[献立を決める独立アプリ\]\([^)]+\) — プロジェクト案（似たプロジェクト: 献立を決める相談アプリ） \/ 未承認/);
    expect(home).toMatch(/- \[読書記録\]\([^)]+\) — プロジェクト案 \/ 未承認/);
    // 判断した案には添えない。
    const c = await byTitle(config);
    await decideProject(config, request(c.get('ベランダ家庭菜園')!, 'reject'));
    expect((await readReviewCandidates(config)).find(i => i.title === 'ベランダ家庭菜園')).not.toHaveProperty('similarProjects');
  });

  test('似ているプロジェクトはIDの順に3件まで添え、HOMEの代表の行にはまとめた案の分も合わせて示す', async () => {
    const { config, vault } = await setup();
    for (const id of ['d', 'b', 'a', 'c']) await addProject(config, { id: `kondate-${id}`, title: `献立アプリ ${id}版` });
    await addProject(config, { id: 'garden', title: '菜園', keywords: ['野菜', '栽培', '収穫', '土'] });
    // 同じ名前の案が2件（1組にまとまる）。後の案だけが、キーワードで「菜園」とも似ている。
    for (const [i, keywords] of [[], ['野菜', '栽培', '収穫']].entries()) {
      await capture(config, { source: 'cli', occurredAt: `2026-10-0${i + 1}T10:00:00Z`, text: `献立アプリについて考えた${i}` });
      await organize(config, new MockLlm([{ ...proposing('献立アプリ'), project_proposal: { title: '献立アプリ', aliases: [], keywords, rationale: '献立アプリの取り組みが書かれている' } }]));
    }
    const review = (await readReviewCandidates(config)).filter(i => i.kind === 'project');
    const lead = review.find(i => i.duplicates?.length)!, member = review.find(i => i.duplicateOf)!;
    expect(lead.similarProjects).toEqual(['kondate-a', 'kondate-b', 'kondate-c']);
    expect(member.similarProjects).toEqual(['garden', 'kondate-a', 'kondate-b']);
    await rebuildDashboard(config);
    expect((await vault.read('HOME.md'))!).toMatch(/- \[献立アプリ\]\([^)]+\) — プロジェクト案（根拠のメモ2件。まとめた案: 献立アプリ）（似たプロジェクト: 献立アプリ a版、献立アプリ b版、献立アプリ c版、菜園） \/ 未承認/);
  });

  test('HOMEとふりかえりは、まとめた組を1件として数え、根拠のメモの件数を示す', async () => {
    const { config, vault } = await setup(); await propose(config, titles);
    await rebuildDigest(config); await rebuildDashboard(config);
    const home = (await vault.read('HOME.md'))!;
    expect(home).toContain('## 確認待ち（2件）');
    expect(home).toMatch(/- \[家庭菜園\]\(90_system\/project-candidates\/PCAN-[0-9A-Z]{26}\.md\) — プロジェクト案（根拠のメモ3件。まとめた案: 家庭菜園の水やり自動化、ベランダ家庭菜園） \/ 未承認/);
    expect(home).not.toMatch(/- \[ベランダ家庭菜園\]/);
    expect(home).toMatch(/- \[読書記録\]\([^)]+\) — プロジェクト案 \/ 未承認/);
    const review = (await vault.read('REVIEW.md'))!;
    expect(review).toContain('確認待ちの候補: 2件');
    expect(review).toMatch(/- \[家庭菜園\]\([^)]+\)（根拠のメモ3件）/);
    expect(review).not.toMatch(/- \[ベランダ家庭菜園\]/);
  });

  test('代表の案を承認すると、まとめた案も同じ判断として扱い、確認待ちと要確認に残さない', async () => {
    const { config, vault } = await setup(); await propose(config, titles);
    const c = await byTitle(config), main = c.get('家庭菜園')!, a = c.get('家庭菜園の水やり自動化')!, d = c.get('ベランダ家庭菜園')!;
    await decideProject(config, request(main, 'approve', [cover(a), cover(d)]));
    expect(await readProjects(config)).toMatchObject([{ id: main.projectId, title: '家庭菜園' }]);
    const after = await byTitle(config);
    expect([...after.values()].map(x => [x.proposal.title, x.status]).sort()).toEqual([['ベランダ家庭菜園', 'approved'], ['家庭菜園', 'approved'], ['家庭菜園の水やり自動化', 'approved'], ['読書記録', 'pending']]);
    expect(after.get('ベランダ家庭菜園')).toMatchObject({ coveredBy: main.candidateId });
    // まとめた案に、あとから反対の判断はできない。同じ判断は、代表の案の判断記録へまとめる。
    await expect(decideProject(config, request(d, 'reject'))).rejects.toThrow('異なる承認・却下記録');
    expect(await decideProject(config, request(d, 'approve'))).toEqual({ candidateId: d.candidateId, projectId: main.projectId, decisionId: `PAPR-${main.candidateId.slice(5)}`, deduped: true });
    expect(await readProjects(config)).toHaveLength(1);
    const review = new Map((await readReviewCandidates(config)).map(i => [i.title, i]));
    expect(review.get('ベランダ家庭菜園')).toMatchObject({ status: 'approved', reflected: true, coveredBy: main.candidateId, decisionId: `PAPR-${main.candidateId.slice(5)}`, targetPath: `10_projects/${main.projectId}/project.md`, warnings: [] });
    expect(review.get('ベランダ家庭菜園')!.confirmationToken).toBeUndefined();
    // まとめて判断された案は、代表の案の判断記録に依存する（自分の判断記録はないことを確かめる）。
    expect(review.get('ベランダ家庭菜園')!.dependencies).toMatchObject({ [d.path]: d.candidateHash, [papr(d)]: null, [papr(main)]: hash((await vault.read(papr(main)))!) });
    expect(review.get('家庭菜園')).toMatchObject({ status: 'approved', reflected: true, duplicates: [a.candidateId, d.candidateId] });
    await rebuildDashboard(config);
    const home = (await vault.read('HOME.md'))!;
    expect(home).toContain('## 確認待ち（1件）');
    expect(home).toContain('## 要確認（0件）');
    expect(home).toMatch(/- \[ベランダ家庭菜園\]\([^)]+\) — プロジェクト案 \/ 承認済み・反映済み（「家庭菜園」とまとめて判断）/);
  });

  test('代表の案を却下すると、まとめた案も却下として扱う', async () => {
    const { config, vault } = await setup(); await propose(config, titles);
    const c = await byTitle(config), main = c.get('家庭菜園')!;
    await decideProject(config, request(main, 'reject', [cover(c.get('家庭菜園の水やり自動化')!), cover(c.get('ベランダ家庭菜園')!)]));
    expect(await readProjects(config)).toHaveLength(0);
    expect([...(await byTitle(config)).values()].map(x => [x.proposal.title, x.status]).sort()).toEqual([['ベランダ家庭菜園', 'rejected'], ['家庭菜園', 'rejected'], ['家庭菜園の水やり自動化', 'rejected'], ['読書記録', 'pending']]);
    const review = new Map((await readReviewCandidates(config)).map(i => [i.title, i]));
    expect(review.get('家庭菜園の水やり自動化')).toMatchObject({ status: 'rejected', reflected: true, coveredBy: main.candidateId });
    // 同じ判断の再送は、同じ記録へまとめる。
    expect(await decideProject(config, request(main, 'reject', [cover(c.get('家庭菜園の水やり自動化')!), cover(c.get('ベランダ家庭菜園')!)]))).toMatchObject({ deduped: true });
    // まとめる案の並びが違うだけの再送も、同じ判断として扱う。
    expect(await decideProject(config, request(main, 'reject', [cover(c.get('ベランダ家庭菜園')!), cover(c.get('家庭菜園の水やり自動化')!)]))).toMatchObject({ deduped: true });
    // 記録した案の一部だけを添えた再送と、添えない再送（QuickAdd・CLI・対応前のアプリ）も、同じ判断として扱う。
    expect(await decideProject(config, request(main, 'reject', [cover(c.get('ベランダ家庭菜園')!)]))).toMatchObject({ deduped: true });
    expect(await decideProject(config, request(main, 'reject'))).toMatchObject({ deduped: true });
    // 記録にない案を添えた再送、内容の違う案を添えた再送、反対の判断は受け付けない。
    await expect(decideProject(config, request(main, 'reject', [cover(c.get('家庭菜園の水やり自動化')!), cover(c.get('読書記録')!)]))).rejects.toThrow('異なる承認・却下記録');
    await expect(decideProject(config, request(main, 'reject', [{ ...cover(c.get('家庭菜園の水やり自動化')!), expectedHash: '0'.repeat(64) }, cover(c.get('ベランダ家庭菜園')!)]))).rejects.toThrow('異なる承認・却下記録');
    await expect(decideProject(config, request(main, 'approve', [cover(c.get('家庭菜園の水やり自動化')!), cover(c.get('ベランダ家庭菜園')!)]))).rejects.toThrow('異なる承認・却下記録');
    // まとめて判断された案への同じ判断は、代表の案の判断記録へまとめる。反対の判断は受け付けない。
    const d = c.get('ベランダ家庭菜園')!;
    expect(await decideProject(config, request(d, 'reject'))).toEqual({ candidateId: d.candidateId, projectId: main.projectId, decisionId: `PAPR-${main.candidateId.slice(5)}`, deduped: true });
    await expect(decideProject(config, request(d, 'approve'))).rejects.toThrow('異なる承認・却下記録');
    await expect(decideProject(config, { ...request(d, 'reject'), confirmationToken: '0'.repeat(64) })).rejects.toThrow('異なる承認・却下記録');
    expect(await vault.read(papr(d))).toBeUndefined();
  });

  test('まとめる案を指定しない判断は、その案だけに効く（まとめる前の判断記録も同じ）', async () => {
    const { config } = await setup(); await propose(config, titles);
    const c = await byTitle(config);
    await decideProject(config, request(c.get('ベランダ家庭菜園')!, 'reject'));
    const after = await byTitle(config);
    expect(after.get('ベランダ家庭菜園')!.status).toBe('rejected');
    expect(after.get('家庭菜園')).toMatchObject({ status: 'pending', duplicates: [c.get('家庭菜園の水やり自動化')!.candidateId] });
    expect(after.get('家庭菜園の水やり自動化')).toMatchObject({ status: 'pending', duplicateOf: c.get('家庭菜園')!.candidateId });
  });

  test('同じ対象ではない案・内容が変わった案・確認待ちではない案は、まとめて判断できない', async () => {
    const { config } = await setup(); await propose(config, titles);
    const c = await byTitle(config), main = c.get('家庭菜園')!, a = c.get('家庭菜園の水やり自動化')!;
    await expect(decideProject(config, request(main, 'approve', [cover(c.get('読書記録')!)]))).rejects.toThrow('まとめて判断する案');
    await expect(decideProject(config, request(main, 'approve', [{ ...cover(a), expectedHash: '0'.repeat(64) }]))).rejects.toThrow('まとめて判断する案');
    await expect(decideProject(config, request(main, 'approve', [cover(a), cover(a)]))).rejects.toThrow();
    await expect(decideProject(config, request(main, 'approve', [cover(main)]))).rejects.toThrow();
    await decideProject(config, request(a, 'reject'));
    await expect(decideProject(config, request(main, 'approve', [cover(a)]))).rejects.toThrow('まとめて判断する案');
    expect(await readProjects(config)).toHaveLength(0);
    expect((await byTitle(config)).get('家庭菜園')!.status).toBe('pending');
  });

  test('判断する案と直接は同じ対象ではない案は、まとめて判断できない', async () => {
    const { config } = await setup(); await propose(config, ['旅行の計画', ['夏の旅行', ['旅行の計画', '写真の整理']], '写真の整理']);
    const c = await byTitle(config), p = c.get('旅行の計画')!, q = c.get('夏の旅行')!, r = c.get('写真の整理')!;
    expect(q.duplicates).toEqual([p.candidateId, r.candidateId]);
    // 「旅行の計画」と「写真の整理」は、代表の「夏の旅行」を介して同じ組にあるだけで、互いには重ならない。
    await expect(decideProject(config, request(p, 'reject', [cover(q), cover(r)]))).rejects.toThrow('まとめて判断する案');
    await decideProject(config, request(q, 'reject', [cover(p), cover(r)]));
    expect([...(await byTitle(config)).values()].map(x => x.status)).toEqual(['rejected', 'rejected', 'rejected']);
  });

  test('同じ対象ではない候補のファイルが読めなくても、まとめた判断を受け付ける', async () => {
    const { config } = await setup(); await propose(config, titles);
    const c = await byTitle(config), main = c.get('家庭菜園')!, a = c.get('家庭菜園の水やり自動化')!, d = c.get('ベランダ家庭菜園')!, other = c.get('読書記録')!;
    await writeFile(join(config.vaultPath, other.path), '壊れた候補');
    await decideProject(config, request(main, 'approve', [cover(a), cover(d)]));
    const review = new Map((await readReviewCandidates(config)).map(i => [i.id, i]));
    expect([main, a, d, other].map(x => review.get(x.candidateId)!.status)).toEqual(['approved', 'approved', 'approved', 'unavailable']);
  });

  test('まとめる案のファイルが読めないときは、判断を受け付けない', async () => {
    const { config } = await setup(); await propose(config, titles);
    const c = await byTitle(config), main = c.get('家庭菜園')!, a = c.get('家庭菜園の水やり自動化')!;
    await writeFile(join(config.vaultPath, a.path), '壊れた候補');
    await expect(decideProject(config, request(main, 'approve', [cover(a)]))).rejects.toThrow('まとめて判断する案');
    expect(await readProjects(config)).toHaveLength(0);
  });

  test('読めない判断記録がある間は、判断前の案を確認待ちに戻さず、判断を止める', async () => {
    const { config, vault } = await setup(); await propose(config, titles);
    const c = await byTitle(config), main = c.get('家庭菜園')!, a = c.get('家庭菜園の水やり自動化')!, d = c.get('ベランダ家庭菜園')!, other = c.get('読書記録')!;
    await decideProject(config, request(main, 'reject', [cover(a), cover(d)]));
    const record = (await vault.read(papr(main)))!;
    // 代表の案の判断記録が途中までしか届いていない。どの案をまとめて判断したかを確かめられない。
    await writeFile(join(config.vaultPath, papr(main)), record.slice(0, 40));
    const broken = new Map((await readReviewCandidates(config)).map(i => [i.id, i]));
    expect(broken.get(main.candidateId)!.status).toBe('unavailable');
    for (const x of [a, d, other]) {
      expect(broken.get(x.candidateId)).toMatchObject({ status: 'stale', warnings: [expect.stringContaining('読めない判断記録')] });
      expect(broken.get(x.candidateId)).not.toHaveProperty('duplicates');
      expect(broken.get(x.candidateId)).not.toHaveProperty('duplicateOf');
    }
    await expect(decideProject(config, request(d, 'approve'))).rejects.toThrow('読めない判断記録');
    await expect(decideProject(config, request(other, 'approve'))).rejects.toThrow('読めない判断記録');
    expect(await readProjects(config)).toHaveLength(0);
    // 判断記録が読めるようになれば、まとめて判断した状態に戻る。
    await writeFile(join(config.vaultPath, papr(main)), record);
    const restored = new Map((await readReviewCandidates(config)).map(i => [i.id, i]));
    expect([main, a, d, other].map(x => restored.get(x.candidateId)!.status)).toEqual(['rejected', 'rejected', 'rejected', 'pending']);
    expect(restored.get(d.candidateId)).toMatchObject({ coveredBy: main.candidateId, warnings: [] });
  });

  test('読めない判断記録があっても、読める判断記録の内容はそのまま使う', async () => {
    const { config, vault } = await setup(); await propose(config, [...titles, '旅行の計画']);
    const c = await byTitle(config), main = c.get('家庭菜園')!, a = c.get('家庭菜園の水やり自動化')!, d = c.get('ベランダ家庭菜園')!, other = c.get('読書記録')!, trip = c.get('旅行の計画')!;
    await decideProject(config, request(other, 'reject'));
    await decideProject(config, request(main, 'reject', [cover(a), cover(d)]));
    // まとめた判断とは関係のない案の判断記録が壊れている。
    await writeFile(join(config.vaultPath, papr(other)), '{');
    const review = new Map((await readReviewCandidates(config)).map(i => [i.id, i]));
    expect([main, a, d, other, trip].map(x => review.get(x.candidateId)!.status)).toEqual(['rejected', 'rejected', 'rejected', 'unavailable', 'stale']);
    expect(review.get(d.candidateId)).toMatchObject({ coveredBy: main.candidateId, warnings: [] });
    // 読める判断記録への同じ判断の再送は、これまでどおり同じ記録へまとめる。判断前の案は受け付けない。
    expect(await decideProject(config, request(main, 'reject', [cover(a), cover(d)]))).toMatchObject({ deduped: true });
    await expect(decideProject(config, request(trip, 'approve'))).rejects.toThrow('読めない判断記録');
    // doctorは、読めない判断記録のパスを示す。
    expect((await doctor(config)).issues).toContain(`プロジェクトの判断記録を読めません: ${papr(other)}`);
  });

  test('確認待ちの行は、案の名前に含まれる記法でリンクを作らせない', async () => {
    const { config, vault } = await setup(); await propose(config, ['\\[資料\\](https://example.com/p) の整理']);
    await rebuildDashboard(config);
    expect(await vault.read('HOME.md')).toMatch(/- \[\\\\\\\[資料\\\\\\\]\(https:\/\/example\.com\/p\) の整理\]\(90_system\/project-candidates\/PCAN-[0-9A-Z]{26}\.md\) — プロジェクト案 \/ 未承認/);
  });

  test('受付の依頼でも、まとめる案をIDとハッシュの組で指定できる', async () => {
    const { config, vault } = await setup(); await propose(config, ['家庭菜園', 'ベランダ家庭菜園']);
    const c = await byTitle(config), main = c.get('家庭菜園')!, d = c.get('ベランダ家庭菜園')!;
    const id = `REQ-${'c'.repeat(32)}`, head = `schema_version: 1\nrequest_id: ${id}\nsource: app\noccurred_at: 2026-10-05T00:00:00Z\noperation: project-approve\ncandidate_id: ${main.candidateId}\ncandidate_hash: ${main.candidateHash}\nconfirmation_token: ${main.confirmationToken}\nconfirmed: true\n`;
    const packet = (extra: string) => `---\n${head}${extra}---\n`;
    // IDとハッシュの数が合わない依頼は受け付けない。
    expect(() => parseIntake(`Input/${id}.md`, packet(`cover_ids:\n  - ${d.candidateId}\n`), 1000)).toThrow();
    expect(() => parseIntake(`Input/${id}.md`, packet(`cover_ids:\n  - ${d.candidateId}\ncover_hashes: []\n`), 1000)).toThrow();
    await vault.create(`Input/${id}.md`, packet(`cover_ids:\n  - ${d.candidateId}\ncover_hashes:\n  - ${d.candidateHash}\n`));
    // 受付は書き込み直後のファイルを待つので、保存済みの時刻にする。
    await utimes(join(config.vaultPath, `Input/${id}.md`), new Date(0), new Date(0));
    expect(await ingest(config)).toMatchObject({ accepted: 1 });
    expect([...(await byTitle(config)).values()].map(x => x.status)).toEqual(['approved', 'approved']);
    expect((await byTitle(config)).get('ベランダ家庭菜園')!.coveredBy).toBe(main.candidateId);
  });
});

describe('整理のときに確認待ちのプロジェクト案を見せる', () => {
  const marker = '入力データ(JSON):\n';
  const payload = (prompt: string) => JSON.parse(prompt.slice(prompt.lastIndexOf(marker) + marker.length)) as { pending_project_proposals?: { title: string; aliases: string[]; keywords: string[] }[] };
  /** 渡した結果を順に返し、受け取った依頼を記録するモデル。 */
  const recording = (results: OrganizeResult[]) => {
    const prompts: string[] = [], mock = new MockLlm(results);
    return { prompts, llm: { complete: async (prompt: string, opts: Parameters<MockLlm['complete']>[1]) => { prompts.push(prompt); return mock.complete(prompt, opts); } } };
  };
  const plain: OrganizeResult = { category: 'unclassified', summary: 'メモ', project_candidates: [], next_action_suggestions: [], extracted: { current: [], next: [], open: [] }, knowledge_candidate: null, new_project_hint: null };
  const withKeywords = (title: string, keywords: string[], aliases: string[] = []): OrganizeResult => ({ ...proposing(title, aliases), project_proposal: { title, aliases, keywords, rationale: `${title}の取り組みが書かれている` } });

  test('確認待ちの案があれば、名前・別名・キーワードを新しい順に渡し、同じ取り組みなら同じ名前を使うよう伝える', async () => {
    const { config } = await setup();
    await capture(config, { source: 'cli', occurredAt: '2026-10-01T10:00:00Z', text: '家庭菜園を始めたい' });
    const first = recording([withKeywords('家庭菜園', ['野菜', 'ベランダ'], ['菜園'])]);
    await organize(config, first.llm);
    // 確認待ちの案がないときは、欄も説明も足さない。
    expect(payload(first.prompts[0]!).pending_project_proposals).toBeUndefined();
    expect(first.prompts[0]).not.toContain('pending_project_proposals');
    await capture(config, { source: 'cli', occurredAt: '2026-10-02T10:00:00Z', text: '読書の記録を付けたい' });
    await organize(config, new MockLlm([withKeywords('読書記録', ['読書'])]));
    await capture(config, { source: 'cli', occurredAt: '2026-10-03T10:00:00Z', text: 'ベランダで野菜を育てる計画の続き' });
    const next = recording([withKeywords('家庭菜園', ['野菜'])]);
    await organize(config, next.llm);
    expect(payload(next.prompts[0]!).pending_project_proposals).toEqual([{ title: '読書記録', aliases: [], keywords: ['読書'] }, { title: '家庭菜園', aliases: ['菜園'], keywords: ['野菜', 'ベランダ'] }]);
    expect(next.prompts[0]).toContain('pending_project_proposalsは、本人の確認を待っている新規プロジェクト案');
    expect(next.prompts[0]).toContain('その案のtitleを一字一句そのままproject_proposal.titleに使う');
    // 同じ名前で返った案は、確認待ちで1件にまとまる。
    const c = (await listProjectCandidates(config)).filter(x => x.proposal.title === '家庭菜園');
    expect(c.map(x => [x.status, x.duplicates?.length ?? 0, x.duplicateOf !== undefined]).sort()).toEqual([['pending', 0, true], ['pending', 1, false]]);
  });

  test('整理するメモから前に作った確認待ちの案は渡さない', async () => {
    const { config, vault } = await setup();
    const first = await capture(config, { source: 'cli', occurredAt: '2026-10-01T10:00:00Z', text: '家庭菜園を始めたい' });
    await organize(config, new MockLlm([proposing('家庭菜園')]));
    const second = await capture(config, { source: 'cli', occurredAt: '2026-10-02T10:00:00Z', text: '読書の記録を付けたい' });
    await organize(config, new MockLlm([proposing('読書記録')]));
    const loaded = { chains: await readCorrectionChains(config), projects: await readProjects(config) };
    const titles = async (inputId: string) => (await pendingProposalRefs(config, vault, inputId, loaded)).map(r => r.title);
    expect(await titles(first.inputId)).toEqual(['読書記録']);
    expect(await titles(second.inputId)).toEqual(['家庭菜園']);
    expect(await titles('IN-01JC3B7Q8K9M0N1P2Q3R4S5T6V')).toEqual(['読書記録', '家庭菜園']);
  });

  test('判断済みの案・古くなった案は渡さず、同じ名前の案は1件にして渡す', async () => {
    const { config } = await setup();
    const memo = await capture(config, { source: 'cli', occurredAt: '2026-09-01T10:00:00Z', text: '家庭菜園を始めたい' });
    await organize(config, new MockLlm([proposing('家庭菜園')]));
    await propose(config, ['読書記録', '旅行の計画', '散歩の記録']);
    // 同じ名前の案が、別のメモからもう2件できる。
    for (const day of ['05', '06']) {
      await capture(config, { source: 'cli', occurredAt: `2026-10-${day}T10:00:00Z`, text: `家庭菜園の続き${day}` });
      await organize(config, new MockLlm([proposing('家庭菜園')]));
    }
    const c = await byTitle(config);
    await decideProject(config, request(c.get('読書記録')!, 'reject'));
    await decideProject(config, request(c.get('旅行の計画')!, 'approve'));
    // このメモを訂正すると、前に作った案は古い案になり、整理し直す。
    await correctInput(config, memo.inputId, { source: 'cli', occurredAt: '2026-10-07T10:00:00Z', text: '家庭菜園はベランダで始めたい' });
    const again = recording([plain]);
    await organize(config, again.llm);
    expect(payload(again.prompts[0]!).pending_project_proposals).toEqual([{ title: '家庭菜園', aliases: [], keywords: [] }, { title: '散歩の記録', aliases: [], keywords: [] }]);
  });

  test('確認待ちの案を足して依頼が上限を超えるときは、案を渡さずに整理する', async () => {
    const { config } = await setup(); await propose(config, ['家庭菜園']);
    await capture(config, { source: 'cli', occurredAt: '2026-10-02T10:00:00Z', text: '読書の記録を付けたい' });
    const prompts: string[] = [];
    const llm = { complete: async (prompt: string, opts: Parameters<MockLlm['complete']>[1]) => { prompts.push(prompt); if (prompt.includes('"pending_project_proposals"')) throw new PromptTooLargeError(); return new MockLlm([plain]).complete(prompt, opts); } };
    expect(await organize(config, llm)).toMatchObject({ processed: 1, failed: 0 });
    // 一覧用の見出しの指示を最初に外し、それでも超えるときに案を外す。
    expect(prompts.map(p => p.includes('"pending_project_proposals"'))).toEqual([true, true, false]);
  });

  test('依頼の組み立ては、確認待ちの案を渡したときだけ欄と説明を足す', () => {
    const input = { schema_version: 1 as const, id: 'IN-01JZ0000000000000000000000', kind: 'memo' as const, source: 'cli', source_event_id: 'e', occurred_at: '2026-10-01T00:00:00Z', received_at: '2026-10-01T00:00:00Z', origin: 'user-note' as const, text: 't', path: 'p' };
    expect(buildOrganizePrompt(input, [])).not.toContain('pending_project_proposals');
    const prompt = buildOrganizePrompt(input, [], false, undefined, [], [], undefined, [{ title: '家庭菜園', aliases: ['菜園'], keywords: ['野菜'] }]);
    expect(payload(prompt).pending_project_proposals).toEqual([{ title: '家庭菜園', aliases: ['菜園'], keywords: ['野菜'] }]);
  });
});
