import { afterEach, expect, test, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { workflowSetup, packet } from './workflow-fixtures.js';
import { aiCandidate } from './review-fixtures.js';
import { hash, markdown, parseMarkdown, Vault } from '../src/storage.js';
import { addProject } from '../src/projects.js';
import { capture } from '../src/capture.js';
import { organize } from '../src/organize.js';
import { MockLlm } from '../src/llm.js';
import { ingest, intakeOperationNames, intakeOperations, intakeReceiptSchema } from '../src/intake.js';
import { readNowItems, setItemResolution } from '../src/item-resolutions.js';
import { addDays } from '../src/item-schedules.js';
import { readProjectCatalog } from '../src/knowledge-scope.js';
import { propose } from '../src/approvals.js';
import { listProjectCandidates } from '../src/project-proposals.js';
import { readGitDrafts } from '../src/git-drafts.js';
import { runCycle } from '../src/cycle.js';
import { ideaIndexPath, readIdeas } from '../src/idea-links.js';
import { rebuildDashboard } from '../src/dashboard.js';
import { runSynthesis, readSynthesisRuns } from '../src/synthesis.js';
import type { HubConfig, LlmClient, OrganizeResult } from '../src/types.js';

/**
 * 全種類の依頼について、受付が書く受領記録（90_system/intake/<受付ID>.json）の文面を固定する。
 * 受領記録は端末（アプリ）が読む形式のため、受付の作りを変えても1文字も変えない。
 * 実行ごとに変わる値（受付ID・ID・ハッシュ）は、同じ値に同じ札を付けて置き換え、値どうしの一致は残す（日時は札だけにする）。
 */
const roots: string[] = [];
afterEach(async () => { vi.restoreAllMocks(); await Promise.all(roots.splice(0).map(p => rm(p, { recursive: true, force: true }))); });
/** 確かめた依頼の種類ごとの、依頼（frontmatterと本文）と受領記録。 */
const seen = new Map<string, { request: Record<string, unknown>; receipt: { operation: string; result: unknown } }>();
const today = (config: HubConfig) => new Intl.DateTimeFormat('sv-SE', { timeZone: config.timezone }).format(new Date());

function normalize(raw: string, config: HubConfig): string {
  const tags = new Map<string, string>(), counts = new Map<string, number>();
  const tag = (kind: string, value: string) => {
    const key = `${kind}\n${value}`;
    if (!tags.has(key)) { const n = (counts.get(kind) ?? 0) + 1; counts.set(kind, n); tags.set(key, `<${kind}${n}>`); }
    return tags.get(key)!;
  };
  // 日時は同じミリ秒に重なることがあるため、一致を残さない。今日の日付は、その日を送る欄（on）だけ置き換える。
  return raw
    .replace(/\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})/g, '<time>')
    .replaceAll(`"on": "${today(config)}"`, '"on": "<today>"')
    .replace(/REQ-U{28}\d{4}/g, m => tag('req', m))
    .replace(/[a-f0-9]{64}/g, m => tag('hash', m))
    .replace(/[0-9A-HJKMNP-TV-Z]{26}/g, m => tag('id', m))
    .replace(/[0-9a-hjkmnp-tv-z]{26}/g, m => tag('lid', m));
}
let serial = 0;
const lastReceipt = async (config: HubConfig) => JSON.parse((await new Vault(config).read(`90_system/intake/REQ-${'U'.repeat(28)}${String(serial).padStart(4, '0')}.json`))!) as { result: Record<string, string> };
/** 依頼を1件置いて受け付け、書かれた受領記録の文面を返す（受付IDは、ID・ハッシュの置き換えにかからない形にする）。 */
async function accept(config: HubConfig, fields: Record<string, unknown>, text = ''): Promise<string> {
  const request_id = `REQ-${'U'.repeat(28)}${String(++serial).padStart(4, '0')}`;
  const { path } = await packet(config, { request_id, source: 'flutter', ...fields }, text);
  const { meta, text: body } = parseMarkdown((await new Vault(config).read(path))!);
  const run = await ingest(config);
  expect(run, String(fields.operation ?? 'capture')).toMatchObject({ accepted: 1, rejected: 0 });
  const raw = (await new Vault(config).read(`90_system/intake/${request_id}.json`))!;
  const operation = JSON.parse(raw).operation as string;
  expect(seen.has(operation), `${operation}を2回確かめています`).toBe(false);
  seen.set(operation, { request: { ...meta, text: body }, receipt: JSON.parse(raw) });
  return normalize(raw, config);
}
const summary = '## 現在地\n- [確認済み] 試作が動いた\n## 次の一手\n- [確認済み] 利用者に見せる\n- [確認済み] 名前を決める\n- [確認済み] 請求書を出す\n- [確認済み] 見積もりを取る\n- [確認済み] 配布先を探す\n- [確認済み] 説明を書く\n## 未解決\n- 配布方法が決まっていない';
async function projectFixture() {
  const { config, vault } = await workflowSetup(roots);
  config.ask = { ...config.ask, enabled: true };
  config.research = { ...config.research!, enabled: true };
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'hub', occurredAt: '2026-10-01T00:00:00Z', receivedAt: '2026-10-01T00:00:00Z', text: summary });
  await organize(config, new MockLlm());
  const items = (await readNowItems(vault, 'hub'))!.items, key = (text: string) => items.find(i => i.text === text)!.key;
  const projectHash = async (id: string) => (await readProjectCatalog(vault)).find(p => p.id === id)!.hash;
  return { config, vault, key, projectHash };
}

test('メモ・訂正・項目の記録・プロジェクト・好みなどの受領記録', async () => {
  const { config, vault, key, projectHash } = await projectFixture();
  const receipts: Record<string, string> = {};
  receipts.capture = await accept(config, { kind: 'memo', project: 'hub', reference: true, reference_title: '資料' }, 'メモの本文');
  const memoId = (await lastReceipt(config)).result.inputId;
  receipts.correct = await accept(config, { operation: 'correct', target_id: memoId }, '訂正した本文');
  receipts['reference-mark'] = await accept(config, { operation: 'reference-mark', input_id: memoId, action: 'remove', confirmed: true });
  // 「違う」の見送り。完了らしいメモから、項目に解決の提案が付く。
  const hinted = await capture(config, { source: 'cli', kind: 'memo', project: 'hub', occurredAt: '2026-10-03T00:00:00Z', receivedAt: '2026-10-03T00:00:00Z', text: '完了: 名前を決める' });
  await organize(config, new MockLlm());
  receipts['item-hint-dismiss'] = await accept(config, { operation: 'item-hint-dismiss', project_id: 'hub', item_key: key('名前を決める'), input_id: hinted.inputId, confirmed: true });
  receipts['item-resolution'] = await accept(config, { operation: 'item-resolution', project_id: 'hub', item_key: key('名前を決める'), action: 'resolve', confirmed: true });
  receipts['item-schedule'] = await accept(config, { operation: 'item-schedule', project_id: 'hub', item_key: key('請求書を出す'), due: '2026-11-30', review_after: null, repeat: { unit: 'month', every: 1 }, confirmed: true });
  receipts['item-occurrence'] = await accept(config, { operation: 'item-occurrence', project_id: 'hub', item_key: key('請求書を出す'), action: 'done', due: '2026-11-30', confirmed: true });
  receipts['item-round-keep'] = await accept(config, { operation: 'item-round-keep', project_id: 'hub', item_key: key('請求書を出す'), confirmed: true });
  receipts['item-effort'] = await accept(config, { operation: 'item-effort', project_id: 'hub', item_key: key('利用者に見せる'), effort: 'hour', confirmed: true });
  receipts['item-contexts'] = await accept(config, { operation: 'item-contexts', project_id: 'hub', item_key: key('利用者に見せる'), contexts: ['自宅'], confirmed: true });
  receipts['item-references'] = await accept(config, { operation: 'item-references', project_id: 'hub', item_key: key('利用者に見せる'), references: [{ kind: 'input', input_id: memoId, title: '説明の下書き' }, { kind: 'url', url: 'https://example.com/guide' }], confirmed: true });
  receipts['item-wait'] = await accept(config, { operation: 'item-wait', project_id: 'hub', item_key: key('見積もりを取る'), waiting: { who: '山田さん', since: '2026-11-10' }, confirmed: true });
  receipts['item-someday'] = await accept(config, { operation: 'item-someday', project_id: 'hub', item_key: key('配布先を探す'), someday: { since: '2026-11-10' }, confirmed: true });
  receipts['item-steps'] = await accept(config, { operation: 'item-steps', project_id: 'hub', item_key: key('説明を書く'), steps: { items: ['目次を作る', '下書きする'], done: 0 }, expected: null, confirmed: true });
  receipts['item-progress'] = await accept(config, { operation: 'item-progress', project_id: 'hub', item_key: key('利用者に見せる'), progress: { since: '2026-11-18', note: '下書きまで' }, expected: null, confirmed: true });
  receipts['item-blocks'] = await accept(config, { operation: 'item-blocks', project_id: 'hub', item_key: key('利用者に見せる'), after: [{ project_id: 'hub', item_key: key('説明を書く') }], confirmed: true });
  receipts['project-definition'] = await accept(config, { operation: 'project-definition', project_id: 'hub', project_hash: await projectHash('hub'), title: '集約ツール', aliases: ['ハブ'], keywords: ['記録'], outcome: '毎日使える', confirmed: true });
  receipts['project-area'] = await accept(config, { operation: 'project-area', project_id: 'hub', project_hash: await projectHash('hub'), area: '仕事', confirmed: true });
  receipts['project-create'] = await accept(config, { operation: 'project-create', project_id: 'project-01jabcdefghjkmnpqrstvwxyz1', title: '読書', aliases: [], keywords: ['本'], area: '家', action_text: '読む本を選ぶ', confirmed: true }, '最初のメモ');
  receipts['person-definition'] = await accept(config, { operation: 'person-definition', person_id: 'person-01jabcdefghjkmnpqrstvwxyz0', action: 'add', name: '鈴木さん', aliases: ['鈴木'], confirmed: true });
  receipts['item-agenda'] = await accept(config, { operation: 'item-agenda', project_id: 'hub', item_key: key('見積もりを取る'), person: 'person-01jabcdefghjkmnpqrstvwxyz0', confirmed: true });
  receipts['item-promise'] = await accept(config, { operation: 'item-promise', project_id: 'hub', item_key: key('説明を書く'), promise: { since: '2026-11-10', person: 'person-01jabcdefghjkmnpqrstvwxyz0' }, confirmed: true });
  receipts['item-delegation'] = await accept(config, { operation: 'item-delegation', project_id: 'hub', item_key: key('請求書を出す'), delegation: { since: '2026-11-10', to: 'codex', note: '候補を3つ挙げる' }, confirmed: true });
  receipts['project-milestones'] = await accept(config, { operation: 'project-milestones', project_id: 'hub', base: null, milestones: [{ title: 'β版を配る', target: '2026-12-31' }, { title: '正式版' }], confirmed: true });
  const milestoneId = (await lastReceipt(config)).result.milestoneIds![0]!;
  receipts['item-milestone'] = await accept(config, { operation: 'item-milestone', project_id: 'hub', item_key: key('説明を書く'), milestone: milestoneId, confirmed: true });
  receipts['record-revisit'] = await accept(config, { operation: 'record-revisit', input_id: memoId, on: '2026-12-20', note: '月末の前に', confirmed: true });
  receipts['record-excerpt'] = await accept(config, { operation: 'record-excerpt', action: 'add', input_id: memoId, note: '残す理由', confirmed: true }, '訂正した本文');
  receipts['project-metrics'] = await accept(config, { operation: 'project-metrics', project_id: 'hub', base: null, metrics: [{ name: '原稿', unit: '枚', direction: 'up', target: 300, target_on: '2027-01-31' }], confirmed: true });
  const metricId = (await lastReceipt(config)).result.metricIds![0]!;
  receipts['metric-value'] = await accept(config, { operation: 'metric-value', project_id: 'hub', metric: metricId, on: today(config), value: 120, note: '2章を書いた', confirmed: true });
  receipts['project-concerns'] = await accept(config, { operation: 'project-concerns', project_id: 'hub', base: null, concerns: [{ text: '締切に間に合わない', sign: '週半ばで半分に届かない', prep: '範囲を削る', weight: 'high', review_on: '2026-12-20' }], confirmed: true });
  receipts.goals = await accept(config, { operation: 'goals', base: null, goals: [{ title: 'βを出す', done_when: '10人に使ってもらう', start: '2026-12-01', end: '2027-03-31', project_ids: ['hub'] }], confirmed: true });
  receipts['item-options'] = await accept(config, { operation: 'item-options', project_id: 'hub', item_key: key('配布方法が決まっていない'), options: [{ label: 'ストアで配る', pros: '更新が楽', cons: '審査に時間がかかる' }, { label: '直接渡す' }], confirmed: true });
  // 答え合わせの日を付けて選択肢から決め、答える。
  const decided = await setItemResolution(config, { projectId: 'hub', itemKey: key('配布方法が決まっていない'), action: 'resolve', decision: { chosen: '直接渡す' }, checkOn: addDays(today(config), 30), source: 'cli' });
  receipts['item-decision-check'] = await accept(config, { operation: 'item-decision-check', project_id: 'hub', item_key: key('配布方法が決まっていない'), resolution_id: decided.resolutionId, outcome: 'good', note: '早く試せた', confirmed: true });
  receipts['keyword-hint-dismiss'] = await accept(config, { operation: 'keyword-hint-dismiss', project_id: 'hub', term: 'Syncthing', confirmed: true });
  receipts['item-unfold'] = await accept(config, { operation: 'item-unfold', project_id: 'hub', item_key: key('名前を決める'), confirmed: true });
  receipts['item-wait-reply'] = await accept(config, { operation: 'item-wait-reply', action: 'dismiss', project_id: 'hub', item_key: key('見積もりを取る'), input_id: hinted.inputId, confirmed: true });
  receipts['client-preferences'] = await accept(config, { operation: 'client-preferences', confirmed: true }, JSON.stringify({ schema_version: 1, device: 'mac', groups: { pins: { updated_at: '2026-11-21T01:00:00Z', value: { ids: ['hub'] } } } }));
  receipts.ask = await accept(config, { operation: 'ask', project: 'hub' }, '配布方法はどうなった？');
  receipts.research = await accept(config, { operation: 'research', project: 'hub', records: false }, '配布方法の選択肢を調べて');
  receipts['weekly-review'] = await accept(config, { operation: 'weekly-review', on: today(config), confirmed: true });
  receipts['day-close'] = await accept(config, { operation: 'day-close', action: 'close', on: today(config), confirmed: true }, '請求書を出す');
  receipts['project-status'] = await accept(config, { operation: 'project-status', project_id: 'hub', project_hash: await projectHash('hub'), status: 'paused', confirmed: true });
  receipts['someday-review'] = await accept(config, { operation: 'someday-review', target: 'project', target_id: 'hub', action: 'keep', on: '2026-11-19', confirmed: true });
  for (const [operation, receipt] of Object.entries(receipts)) expect(receipt).toMatchSnapshot(operation);
}, 60_000);

test('プロジェクトの統合と取り消しの受領記録', async () => {
  const { config, vault } = await workflowSetup(roots);
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await addProject(config, { id: 'tool', title: 'まとめツール', aliases: ['まとめ'] });
  const definition = async (id: string) => hash((await vault.read(`10_projects/${id}/project.md`))!);
  const merge = await accept(config, { operation: 'project-merge', project_id: 'tool', project_hash: await definition('tool'), into_id: 'hub', into_hash: await definition('hub'), confirmed: true });
  const unmerge = await accept(config, { operation: 'project-unmerge', project_id: 'tool', project_hash: await definition('tool'), into_id: 'hub', into_hash: await definition('hub'), confirmed: true });
  expect(merge).toMatchSnapshot('project-merge');
  expect(unmerge).toMatchSnapshot('project-unmerge');
});

test('知識の候補の採用・見送り・取り下げと、方針の「まだ有効」の受領記録', async () => {
  const { config, vault } = await workflowSetup(roots);
  const adopt = await propose(config, { claim: '正本はMarkdownとする', kind: 'decision', rationale: '復旧しやすい' });
  const approved = await accept(config, { operation: 'knowledge-approve', scope: 'global', candidate_id: adopt.candidateId, candidate_hash: adopt.hash, confirmed: true });
  const knowledgeId = (await lastReceipt(config)).result.knowledgeId!;
  const drop = await propose(config, { claim: '使わない方針', kind: 'decision', rationale: '試し' });
  const rejected = await accept(config, { operation: 'knowledge-reject', candidate_id: drop.candidateId, candidate_hash: drop.hash, confirmed: true });
  const fileHash = async () => hash((await vault.read((await vault.files('30_knowledge')).find(p => p.endsWith(`/${knowledgeId}.md`))!))!);
  const kept = await accept(config, { operation: 'policy-keep', knowledge_id: knowledgeId, knowledge_hash: await fileHash(), confirmed: true });
  const retired = await accept(config, { operation: 'knowledge-retire', target_id: knowledgeId, target_hash: await fileHash(), confirmed: true });
  expect(approved).toMatchSnapshot('knowledge-approve');
  expect(rejected).toMatchSnapshot('knowledge-reject');
  expect(kept).toMatchSnapshot('policy-keep');
  expect(retired).toMatchSnapshot('knowledge-retire');
});

test.each(['project-approve', 'project-reject'] as const)('プロジェクトの案の%sの受領記録', async operation => {
  const { config } = await aiCandidate(roots, true);
  const [candidate] = await listProjectCandidates(config);
  expect(await accept(config, { operation, candidate_id: candidate!.candidateId, candidate_hash: candidate!.candidateHash, confirmation_token: candidate!.confirmationToken, confirmed: true })).toMatchSnapshot(operation);
});

test('整理のやり直しの受領記録', async () => {
  const { config } = await workflowSetup(roots);
  const saved = await capture(config, { source: 'cli', text: 'いつか試す', occurredAt: '2026-11-20T00:00:00Z', receivedAt: '2026-11-20T00:00:00Z' });
  expect((await organize(config, { complete: async () => ({ text: '{不正JSON' }) } as unknown as LlmClient)).failed).toBe(1);
  expect(await accept(config, { operation: 'organize-retry', input_id: saved.inputId, attempts: 1, confirmed: true })).toMatchSnapshot('organize-retry');
});

test('gitの下書きの見送りの受領記録', async () => {
  const { config: base } = await workflowSetup(roots);
  const dir = await mkdtemp(join(tmpdir(), 'ctx-git-')); roots.push(dir);
  const env = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com', GIT_AUTHOR_DATE: '2026-11-01T01:00:00Z', GIT_COMMITTER_DATE: '2026-11-01T01:00:00Z' };
  execFileSync('git', ['init', '-q', dir]); await writeFile(join(dir, 'f.txt'), '0');
  execFileSync('git', ['-C', dir, 'add', '.']); execFileSync('git', ['-C', dir, 'commit', '-q', '-m', '画面を追加'], { env });
  const config = { ...base, git: { enabled: true, repos: [{ projectId: 'hub', path: dir }], maxCommits: 30, lookbackDays: 3650 } };
  await addProject(config, { id: 'hub', title: '集約ツール' });
  await runCycle(config, new MockLlm());
  const [draft] = await readGitDrafts(config);
  expect(await accept(config, { operation: 'git-draft-dismiss', draft_id: draft!.id, draft_hash: draft!.hash, confirmed: true })).toMatchSnapshot('git-draft-dismiss');
});

test('NOWの競合の片付けの受領記録', async () => {
  const { config, vault } = await workflowSetup(roots);
  const nowPath = '10_projects/context-hub/NOW.md';
  await vault.write('10_projects/context-hub/project.md', markdown({ id: 'context-hub', title: 'コンテキスト集約', aliases: [], keywords: ['集約'], status: 'active' }, '# プロジェクト\n'));
  const report = async (at: string, current: string) => {
    await capture(config, { source: 'file', kind: 'work-summary', tool: 'codex', project: 'context-hub', occurredAt: at, text: `## 現在地\n- [確認済み] ${current}` });
    const result: OrganizeResult = { category: 'project-update', summary: current, project_candidates: [], next_action_suggestions: [], extracted: { current: [{ text: current, status: 'confirmed' }], next: [{ text: 'ローカルでテストする', status: 'confirmed' }], open: [] }, knowledge_candidate: null, new_project_hint: null };
    await organize(config, new MockLlm([result]));
  };
  await report('2026-09-14T12:00:00+09:00', '実装済み');
  const edited = (await vault.read(nowPath))!.replace('<!-- ctx:auto:start -->', '手動メモ: 消さない\n\n<!-- ctx:auto:start -->').replace('- 実装済み', '- 人が直した現在地');
  await vault.write(nowPath, edited);
  await report('2026-09-15T12:00:00+09:00', '公開準備中');
  expect(await accept(config, { operation: 'conflict-resolve', target: nowPath, target_hash: hash(edited), confirmed: true })).toMatchSnapshot('conflict-resolve');
});

test('似ているアイデアを束ねる受領記録', async () => {
  const { config, vault } = await workflowSetup(roots);
  for (const [i, text] of ['開発再開を助ける仕組みがあると面白そう', '数日ぶりの開発再開を助ける仕組み、面白そう。'].entries())
    await capture(config, { source: 'cli', text, occurredAt: `2026-11-0${i + 1}T00:00:00Z` });
  await organize(config, new MockLlm());
  await rebuildDashboard(config);
  const index = JSON.parse((await vault.read(ideaIndexPath))!) as { candidates: { ideas: string[]; hashes: string[] }[] };
  expect(index.candidates).toHaveLength(1);
  expect((await readIdeas(vault)).length).toBe(2);
  const [candidate] = index.candidates;
  expect(await accept(config, { operation: 'idea-link', idea_ids: candidate!.ideas, idea_hashes: candidate!.hashes, action: 'link', confirmed: true })).toMatchSnapshot('idea-link');
});

test('今週の気づきへの反応の受領記録', async () => {
  const { config, vault } = await workflowSetup(roots);
  config.organize.maxItemsPerRun = 200;
  config.synthesis = { ...config.synthesis, enabled: true };
  for (const [text, when] of [['資格の講習に関心がある', '2026-11-03T09:00:00+09:00'], ['資格の講習を受ける必要がある', '2026-11-10T09:00:00+09:00']] as const)
    await capture(config, { source: 'cli', occurredAt: when, receivedAt: when, text });
  await organize(config, new MockLlm());
  const marker = '入力データ(JSON):\n';
  const llm: LlmClient = { complete: async prompt => {
    const memos = (JSON.parse(prompt.slice(prompt.lastIndexOf(marker) + marker.length)) as { memos: { ref: string; text: string }[] }).memos;
    const ref = (text: string) => memos.find(m => m.text.includes(text))!.ref;
    return { text: JSON.stringify({ connections: [{ refs: [ref('関心がある'), ref('受ける必要がある')], text: '関心が受ける必要へ進んでいるように見えます' }], shifts: [], stalled: [], actions: [], questions: [] }), model: 'test/model-a' };
  } };
  expect(await runSynthesis(config, llm, { now: new Date('2026-11-15T00:00:00Z') })).toMatchObject({ ran: true, status: 'ok' });
  const run = (await readSynthesisRuns(vault)).runs[0]!;
  expect(await accept(config, { operation: 'insight-reaction', run_id: run.id, item_key: run.items[0]!.key, reaction: 'useful', occurred_at: '2026-11-16T10:00:00+09:00', confirmed: true })).toMatchSnapshot('insight-reaction');
});

// 受付の登録表の全種類を、このファイルで1回ずつ確かめたこと（依頼の種類を足したら、ここにも代表の依頼を足す）。
test('受付の全種類の受領記録を確かめている', () => {
  expect([...seen.keys()].sort()).toEqual([...intakeOperationNames].sort());
});

/** 同じ形の結果を返す種類の組（受領記録のoperationで見分ける）。ほかの組を足すときは、端末が結果の形だけで種類を決めていないか確かめる。 */
const sharedResults = [['capture', 'correct'], ['project-approve', 'project-reject']];
test('依頼と受領記録の結果の形が、ほかの種類の定義と重ならない', () => {
  expect(seen.size).toBe(intakeOperations.length);
  for (const [operation, { request, receipt }] of seen) {
    expect(intakeOperations.filter(d => d.request.safeParse(request).success).map(d => d.operation), operation).toEqual([operation]);
    const expected = sharedResults.find(group => group.includes(operation)) ?? [operation];
    expect(intakeOperations.filter(d => d.result.safeParse(receipt.result).success).map(d => d.operation).sort(), operation).toEqual([...expected].sort());
    // 受領記録は、操作名と結果の形の組で確かめる（結果の形が合っても、ほかの種類の受領記録としては読まない）。
    expect(intakeReceiptSchema.safeParse(receipt).success, operation).toBe(true);
    for (const other of intakeOperationNames) if (!expected.includes(other)) expect(intakeReceiptSchema.safeParse({ ...receipt, operation: other }).success, `${operation}の結果を${other}として読んだ`).toBe(false);
  }
});
