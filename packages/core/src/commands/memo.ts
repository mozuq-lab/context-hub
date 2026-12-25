import { cliEventId, output, type RegisterCommand } from '../cli-shared.js';
import { readCorrectionChains } from '../corrections.js';
import { rebuildDashboard } from '../dashboard.js';
import { listText } from '../markdown-text.js';
import { memoBlocks } from '../memo-blocks.js';
import { readMixedMemos, setMemoSplit, splitMarkNotices, type MemoSplitPart } from '../memo-split-actions.js';
import { MEMO_SPLIT_PARTS_MAX, memoSplitState, readMemoSplits } from '../memo-splits.js';
import { hash, Vault } from '../storage.js';
import type { HubConfig } from '../types.js';

/** 「1-2:project-id」「3」の形の指定を、まとまりの範囲にする。 */
function parsePart(value: string, blocks: { start: number; end: number }[]): MemoSplitPart {
  const m = /^(\d+)(?:-(\d+))?(?::([a-z0-9][a-z0-9-]{1,40}))?$/.exec(value.trim()), from = Number(m?.[1]), to = Number(m?.[2] ?? m?.[1]);
  if (!m || from < 1 || to < from || to > blocks.length) throw new Error(`--partは「まとまりの番号」か「始め-終わり」の後に「:プロジェクトID」を付けて指定してください（1〜${blocks.length}。例: 1-2:my-project）: ${value}`);
  return { start: blocks[from - 1]!.start, end: blocks[to - 1]!.end, ...(m[3] ? { project: m[3] } : {}) };
}
async function chainOf(config: HubConfig, id: string) {
  const chain = (await readCorrectionChains(config)).find(c => [c.root, ...c.revisions].some(i => i.id === id));
  if (!chain) throw new Error('メモが見つかりません');
  return chain;
}

/** memo: 1つのメモに混ざった話を、話ごとに分ける。 */
export const registerMemo: RegisterCommand = (program, config) => {
  const memo = program.command('memo').description('1つのメモに混ざった話を、話ごとに分ける。分けた話は独立したメモとして整理し、元のメモは原文のまま残す（分けている間は件数・検索・NOWでは数えない）');
  memo.command('mixed').description('複数の話が混ざっているかもしれないメモ（2つ以上のプロジェクトに結び付いたもの）を新しい順に表示する。モデルは使わない')
    .option('--json', 'JSONで表示する')
    .action(async (opts: { json?: boolean }) => {
      const c = await config(), list = await readMixedMemos(c, new Vault(c));
      if (opts.json) { output(list); return; }
      output([...(list.total ? list.memos.map(m => `- ${m.input_id}（${m.projects.join('・')}） ${listText(m.text)}`) : ['混ざっているかもしれないメモはありません']), ...(list.total > list.memos.length ? [`ほか${list.total - list.memos.length}件`] : [])].join('\n'));
    });
  memo.command('show <input-id>').description('メモの本文を、分けるときのまとまり（段落・箇条書き）に番号を付けて表示する。分けてあれば、分けたメモのIDと行き先も表示する')
    .action(async (id: string) => {
      const c = await config(), chain = await chainOf(c, id), split = memoSplitState((await readMemoSplits(new Vault(c))).records).splits.get(chain.root.id);
      output([
        ...(split ? [`${split.parts.length}つに分けています: ${split.parts.map(p => `${p.input_id}（${p.project_id ?? '未定'}）`).join('、')}`, ''] : []),
        ...memoBlocks(chain.latest.text).map((b, i) => `[${i + 1}] ${chain.latest.text.slice(b.start, b.end)}`),
      ].join('\n'));
    });
  memo.command('split <input-id>').description(`メモを話ごとに分ける（1つのメモから${MEMO_SPLIT_PARTS_MAX}つまで）。番号はmemo showで確かめる。選ばなかったまとまりは元のメモにだけ残り、次の一手・未解決には載らない`)
    .requiredOption('--part <番号[:プロジェクトID]>', '分ける話。「1-2:プロジェクトID」のように、まとまりの番号と行き先を書く（行き先を省くと未定）。話の数だけ繰り返す', (value: string, all: string[]) => [...all, value], [] as string[])
    .option('--confirm', '確認済みとして記録する')
    .action(async (id: string, opts: { part: string[]; confirm?: boolean }) => {
      const c = await config(), vault = new Vault(c), chain = await chainOf(c, id), text = chain.latest.text, blocks = memoBlocks(text), parts = opts.part.map(p => parsePart(p, blocks));
      const lost = await splitMarkNotices(c, vault, chain.root.id, parts.map(p => text.slice(p.start, p.end)));
      if (!opts.confirm) {
        output([...parts.map((p, i) => `${i + 1}. ${p.project ?? '未定'}\n${text.slice(p.start, p.end)}`), ...(lost.length ? ['', '引き継げない印（分ける範囲に項目の文がありません）:', ...lost.map(l => `- ${l.text}: ${l.marks.join('・')}`)] : []), '', 'この分け方でよければ --confirm を付けて実行してください'].join('\n'));
        process.exitCode = 1;
        return;
      }
      const { records } = await readMemoSplits(vault), shape = hash(JSON.stringify([chain.latest.id, parts])).slice(0, 16);
      const result = await setMemoSplit(c, { action: 'split', inputId: chain.root.id, textInputId: chain.latest.id, textHash: hash(text), parts, source: 'cli', sourceEventId: cliEventId(`cli:memo-split:${chain.root.id}:${shape}`, records.filter(r => r.input_id === chain.root.id)) });
      await rebuildDashboard(c);
      output({ ...result, ...(lost.length ? { not_carried: lost } : {}) });
    });
  const answer = (name: string, action: 'undo' | 'keep', description: string) => memo.command(`${name} <input-id>`).description(description).requiredOption('--confirm', '確認済みとして記録する')
    .action(async (id: string) => {
      const c = await config(), vault = new Vault(c), chain = await chainOf(c, id), { records } = await readMemoSplits(vault), mine = records.filter(r => r.input_id === chain.root.id);
      const common = { inputId: chain.root.id, source: 'cli', sourceEventId: cliEventId(`cli:memo-${action}:${chain.root.id}`, mine) }, split = memoSplitState(records).splits.get(chain.root.id);
      if (action === 'undo' && !split) throw new Error('このメモは今は分けていません');
      const result = await setMemoSplit(c, action === 'undo' ? { action, splitId: split!.id, ...common } : { action, ...common });
      await rebuildDashboard(c);
      output(result);
    });
  answer('unsplit', 'undo', '分けるのをやめる。元のメモを元どおりに数え、分けたメモは数えない（ファイルは残る）');
  answer('keep', 'keep', '「混ざっているかも」に、このままでいいと答える（memo mixedと週次レビューに出さない）');
};
