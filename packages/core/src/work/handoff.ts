import type { PolicyBundle } from '../policies.js';
import { Vault } from '../storage.js';
import type { HubConfig } from '../types.js';
import { readActivation } from './activation.js';
import { readWorkScreen } from './publication.js';
import { shareWork, type publicWork } from './public.js';

type Shared = ReturnType<typeof publicWork>;

/** 比較中と切り戻し後だけ従来の資料を使う。控えの世代は現行の資料として渡さない。 */
export async function readHandoff(config: HubConfig) {
  const gate = await readActivation(new Vault(config));
  if (!gate || gate.mode === 'legacy') return;
  if (gate.mode === 'staging') return { notice: '本人の一覧を準備中です。利用開始をお待ちください。' };
  if (gate.mode === 'paused') return { notice: '本人の一覧は停止中です。再開をお待ちください。' };
  const { screen, updating } = await readWorkScreen(config);
  if (!screen || updating || screen.generation !== gate.generation) {
    return { notice: '本人の一覧を更新中です。同期と再集計を確認してください。' };
  }
  return shareWork(config, screen.view);
}

export type Handoff = Awaited<ReturnType<typeof readHandoff>>;

// 検証済みの必須方針を一部だけ落とすと判断が変わる。名前を含むときは引き継ぎを中止する。
export async function sharedPolicies(config: HubConfig, bundle: PolicyBundle) {
  const handoff = await readHandoff(config);
  if (!handoff) return bundle;
  if ('notice' in handoff) throw new Error(handoff.notice);
  const check = (value: string) => {
    const text = handoff.safe(value);
    if (text === '（非公開）') throw new Error('必須方針に非公開の相手が含まれます');
    return text;
  };
  const entries = (list: PolicyBundle['global']) => list.map(e => ({ ...e, claim: check(e.claim) }));
  return { ...bundle, global: entries(bundle.global), project: entries(bundle.project), warnings: bundle.warnings.map(check) };
}

const stamp = (work: Shared) => '本人の一覧　業務日 ' + work.day + ' / 世代 ' + work.generation;
const references = (row: Shared['decisions'][number] | Shared['items'][number]) =>
  [row.project_id, ...row.sources.map(s => s.revision)].filter(Boolean).join(' ');
const itemLine = (row: Shared['items'][number]) =>
  ['-', row.item_id, row.text, row.due && '期日 ' + row.due, references(row)].filter(Boolean).join(' ');

export function sharedDecisions(work: Shared, offset = 0, limit = work.decisions.length, standalone = true) {
  const shown = work.decisions.slice(offset, offset + limit), next = offset + shown.length;
  return [
    '# 決めたこと（' + work.counts.decisions + '）', ...(standalone ? [stamp(work)] : []),
    '有効な決定の参照先だけを示します。結論と理由は本人が確認できます。',
    ...shown.map(d => ['-', d.decision_id, d.item_id, references(d)].filter(Boolean).join(' ')),
    ...(next < work.decisions.length ? ['続きは offset ' + next + ' から読めます。'] : []),
  ].join('\n');
}

export function sharedItems(work: Shared) {
  const lines = [stamp(work)];
  for (const [kind, label] of [['task', 'やること'], ['question', '検討中'], ['held', '保留中']] as const) {
    const rows = work.items.filter(i => kind === 'held' ? i.state === 'held' : i.kind === kind && i.state === 'open');
    lines.push('', '# ' + label + '（' + rows.length + '）', ...rows.map(itemLine));
  }
  return lines.join('\n');
}

export function sharedToday(work: Shared) {
  const items = new Map(work.items.map(i => [i.item_id, i]));
  const labels = new Map([['selected', '本人の選択'], ['due', '今日が期日'], ['overdue', '期限超過'], ['progress', '取りかかり中']]);
  return [stamp(work), '# 今日（' + work.today.length + '）', '端末内だけの選択は含みません。',
    ...work.today.map(row => itemLine(items.get(row.item_id)!) + '（' + row.reasons.map(r => labels.get(r)).join('・') + '）'),
  ].join('\n');
}
