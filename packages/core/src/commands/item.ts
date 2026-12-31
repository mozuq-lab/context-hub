import { Option, type Command } from 'commander';
import { ACTION_SECTION_KEY, ACTION_TEXT_CHARS, actionSection } from '../actions.js';
import { moveAction } from '../action-moves.js';
import { capture, readInputs } from '../capture.js';
import { rebuildDashboard } from '../dashboard.js';
import { CONTEXT_TAGS_MAX } from '../item-contexts.js';
import { itemEfforts, type ItemEffort } from '../item-efforts.js';
import { itemDetail, itemSummary } from '../item-detail.js';
import { setItemResolution, readNowItems, readItemResolutions, exclusionReasons, exclusionReasonLabels, itemKey, UNASSIGNED_SCOPE } from '../item-resolutions.js';
import { dueFirmnessLabels, repeatLabel, repeatOfListed } from '../item-schedules.js';
import { eventAfterUndos } from '../answer-undos.js';
import { dismissResolutionHint } from '../resolution-hints.js';
import { unfoldItem } from '../item-folds.js';
import { CANDIDATE_DECLINES_MAX, allDeclined, declineCandidates, readCandidateDeclines } from '../candidate-declines.js';
import { Vault, hash } from '../storage.js';
import { DECIDED_CHARS, DECISION_REASON_CHARS, decisionsByResolution, readItemOptions } from '../item-options.js';
import { DECISION_CHECK_MAX_DAYS, DECISION_CHECK_NOTE_CHARS, answerDecisionCheck, decisionCheckViews, readDecisionChecks, type DecisionCheckOutcome } from '../item-decision-checks.js';
import { readDueLoad } from '../today.js';
import { DUE_LOAD_DAYS_MAX } from '../item-load.js';
import { dateOrMonthsArg, output, positive, type LoadConfig, type RegisterCommand } from '../cli-shared.js';
import { parseRepeat, registerItemMarkCommands } from './item-marks.js';
import { todayIn } from '../day-rule.js';

/** item: NOWの次の一手・未解決を、本人の確認で完了・解決にする、誤りとして外す、未解決へ戻す。印（期日・手間の目安など）はitem-marks.ts。 */
export const registerItem: RegisterCommand = (program, config) => {
  const item = program.command('item').description('NOWの次の一手・未解決を、本人の確認で完了・解決にする、誤りとして外す、または未解決へ戻す');
  listCommand(item, config);
  showCommand(item, config);
  loadCommand(item, config);
  resolveCommands(item, config);
  excludeCommand(item, config);
  addCommand(item, config);
  moveCommand(item, config);
  declineCommands(item, config);
  dismissHintCommand(item, config);
  unfoldCommand(item, config);
  decisionCheckCommands(item, config);
  registerItemMarkCommands(item, config);
};

function listCommand(item: Command, config: LoadConfig): void {
  item.command('list <project>').description('直近に生成したNOWの項目とキーを表示')
    .action(async id => {
      const items = await readNowItems(new Vault(await config()), id);
      if (!items) throw new Error('NOW項目の記録がありません。cycleを実行してください');
      output(items.items.map(i => itemSummary(i)));
    });
}


function showCommand(item: Command, config: LoadConfig): void {
  item.command('show <project> <key>').description('1つの項目の詳細を表示（元のメモ・付いている印・この項目を先に済ませることに選んでいる項目・印と報告の経緯。記録は書かない）')
    .action(async (id, key) => {
      const detail = await itemDetail(await config(), id, key);
      output({
        project_id: detail.project_id,
        ...itemSummary(detail.item),
        origin: detail.origin,
        prerequisites: detail.prerequisites,
        dependents: detail.dependents,
        references: detail.references,
        item_notes: detail.notes,
        history: detail.history,
        past_checks: detail.past_checks,
        problems: detail.problems,
      });
    });
}

function loadCommand(item: Command, config: LoadConfig): void {
  item.command('load').description('期日が重なる日: 今日から日ごとに、期日の来る項目の件数と手間の目安の合計を表示（定例の次の回も推定して数える。記録は書かない）')
    .option('--days <n>', `数える日数（1〜${DUE_LOAD_DAYS_MAX}。省くと設定のdueLoad.days）`, positive)
    .option('--json', '日ごとの件数・手間の合計・項目をJSONで出す')
    .action(async (opts: { days?: number; json?: boolean }) => {
      if (opts.days !== undefined && opts.days > DUE_LOAD_DAYS_MAX) throw new Error(`日数は${DUE_LOAD_DAYS_MAX}日以内にしてください`);
      const { load, text } = await readDueLoad(await config(), opts.days !== undefined ? { days: opts.days } : {});
      output(opts.json ? load : text);
    });
}

function resolveCommands(item: Command, config: LoadConfig): void {
  for (const action of ['resolve', 'reopen'] as const) {
    const command = item.command(`${action} <project> <key>`).description(action === 'resolve' ? `項目を完了・解決にする。未解決に並べた選択肢（item options）から決めるときは--chooseで選んだ選択肢の名前を、選択肢を使わずに決めたときは--decidedで決めたことを添える（経緯に「◯◯にした」と見送った案が残る）` : '解決済み、または誤りとして外した項目を未解決へ戻す');
    if (action === 'resolve') command
      .option('--choose <label>', '並べた選択肢から選んだ選択肢の名前（選択肢を並べた未解決だけ）')
      .option('--decided <text>', `決めたこと（1行${DECIDED_CHARS}文字以内。選択肢を並べていなくても書ける。プロジェクトの未解決だけで、--chooseとは一緒に使えない）`)
      .option('--reason <text>', `決めた理由（任意・1行${DECISION_REASON_CHARS}文字以内。--chooseか--decidedと一緒に使う）`)
      .option('--check-on <date>', `答え合わせの日（YYYY-MM-DD か 1m・3m のような月数。未解決を解決にするときだけ。その日にHOMEの「答え合わせ」に出る）`);
    command
      .requiredOption('--confirm', '項目を確認した本人による報告')
      .action(async (id, key, opts: { choose?: string; decided?: string; reason?: string; checkOn?: string }) => {
        if (opts.choose !== undefined && opts.decided !== undefined) throw new Error('--chooseと--decidedは、どちらか1つを指定してください');
        if (opts.reason !== undefined && opts.choose === undefined && opts.decided === undefined) throw new Error('--reasonは、--chooseか--decidedと一緒に指定してください');
        const c = await config(), vault = new Vault(c);
        const checkOn = opts.checkOn === undefined ? undefined : checkOnArg(opts.checkOn, todayIn(c));
        // 直前の記録を含めて受付IDにする。直前がCLIの同じ操作なら同じ受付IDで再送し、記録後の停止から回復する。
        // 決めたことを添えるときは、内容の短いハッシュも受付IDに入れる（決めた記録を書いた後の停止から、同じ内容の再送で回復する）。
        const reason = opts.reason !== undefined ? { reason: opts.reason } : {};
        const decision = opts.choose !== undefined ? { chosen: opts.choose, ...reason } : opts.decided !== undefined ? { decided: opts.decided, ...reason } : undefined;
        const tag = decision || checkOn ? `:${hash(JSON.stringify({ ...decision, ...(checkOn ? { checkOn } : {}) })).slice(0, 16)}` : '';
        const last = (await readItemResolutions(vault)).filter(r => r.project_id === id && r.item_key === key).at(-1);
        const event = last && last.source === 'cli' && last.action === action && last.source_event_id && (/:[0-9a-f]{16}$/.exec(last.source_event_id)?.[0] ?? '') === tag ? last.source_event_id : `cli:${key}:${action}:${last?.id ?? 'none'}${tag}`;
        const result = await setItemResolution(c, { projectId: id, itemKey: key, action, ...(decision ? { decision } : {}), ...(checkOn ? { checkOn } : {}), source: 'cli', sourceEventId: event });
        await rebuildDashboard(c);
        output(result);
      });
  }
}

function excludeCommand(item: Command, config: LoadConfig): void {
  item.command('exclude <project> <key>').description(`AIの読み違いなどの誤りとして項目を外す（完了・解決とは数えない）。理由: ${exclusionReasons.map(r => `${r}=${exclusionReasonLabels[r]}`).join('、')}。読み違いと、AIが推定した帰属への「別のプロジェクトの話」は、次のcycleで元のメモを読み直す。out-of-scopeは--not-doingで、当たったプロジェクトの「やらないこと」の行を指定する`)
    .addOption(new Option('--reason <reason>', '外す理由').choices([...exclusionReasons]).makeOptionMandatory())
    .option('--note <text>', '一言（200文字以内・1行。次からの整理でAIへ渡す）')
    .option('--not-doing <line>', '当たった「やらないこと」の行（--reason out-of-scopeのときだけ。project listで確認した行をそのまま）')
    .requiredOption('--confirm', '項目を確認した本人による報告')
    .action(async (id, key, opts) => {
      const c = await config(), vault = new Vault(c);
      // 完了報告と同じく、直前の記録を含めて受付IDにする。直前がCLIの同じ内容なら同じ受付IDで再送し、記録後の停止から回復する。
      const last = (await readItemResolutions(vault)).filter(r => r.project_id === id && r.item_key === key).at(-1);
      const event = last && last.source === 'cli' && last.action === 'exclude' && last.reason === opts.reason && last.note === opts.note && last.not_doing_line === opts.notDoing && last.source_event_id ? last.source_event_id : `cli:${key}:exclude:${last?.id ?? 'none'}`;
      const result = await setItemResolution(c, { projectId: id, itemKey: key, action: 'exclude', reason: opts.reason, note: opts.note, ...(opts.notDoing !== undefined ? { notDoingLine: opts.notDoing } : {}), source: 'cli', sourceEventId: event });
      await rebuildDashboard(c);
      output(result);
    });
}

// 本人が決めた行動を、モデルを通さずにNOWの次の一手へ載せる。AIが読み取った行を行動にするときは、元の行を--from-key（キー付きの項目）か--fromと--from-text（提案）で示す。
function addCommand(item: Command, config: LoadConfig): void {
  item.command('add <project> [text]').description(`本人が決めた行動を次の一手に追加する（1行・${ACTION_TEXT_CHARS}文字以内。モデルを使わない）。projectを${UNASSIGNED_SCOPE}にすると、プロジェクト未定の次の一手に追加する。--openを付けると、決めたいことを問いとして未解決に追加する。AIが読み取った行を行動にするときは元の行を指定し、textを省くと元の本文のまま追加する`)
    .option('--open', '次の一手ではなく、未解決に問い（決めたいこと）として追加する（プロジェクトの中だけ）')
    .option('--from-key <key>', '行動にするNOWの項目のキー（item listで確認）')
    .option('--from <input-id>', '行動にする提案の根拠の入力ID')
    .option('--from-text <text>', '行動にする提案の本文（ラベルを除く）')
    .addOption(new Option('--effort <effort>', '一緒に付ける手間の目安').choices([...itemEfforts]))
    .option('--context <tag>', `一緒に付ける場所・道具の札（1つずつ指定。繰り返して複数可・${CONTEXT_TAGS_MAX}個まで。同じ受付IDの再送では最初の札のまま）`, (v: string, p: string[] | undefined) => [...(p ?? []), v])
    .option('--due <date>', '一緒に付ける期日（YYYY-MM-DD。同じ受付IDの再送では最初の期日のまま）')
    .option('--repeat <rule>', '一緒に付ける定例の繰り返し（daily・weekly・monthly・14d・2w・3m、曜日はweekdays（平日）・mon,wed,friなど。noneは付けない）。--dueが必要')
    .addOption(new Option('--firmness <value>', '一緒に付ける期日の重み（firm=必ず・soft=目安）。--dueが必要').choices(['firm', 'soft']))
    .option('--done', 'もう済んでいる提案を、行動として引き取ると同時に完了にする（--fromと--from-textが必要。キーのある項目はitem resolveを使う）')
    .option('--event-id <id>', '再送判定用ID（付けると、途中で止まった追加を同じIDで再送しても重複しない）')
    .requiredOption('--confirm', '文面を確認した本人による追加')
    .action(async (id, text, opts) => {
      const c = await config(), vault = new Vault(c), section = opts.open ? 'open' : 'next';
      if (opts.open && (opts.fromKey !== undefined || opts.from !== undefined || opts.fromText !== undefined)) throw new Error('--openと--from-key・--from・--from-textは同時に指定できません（AIが読み取った未解決は、そのまま選択肢や期日を付けられます）');
      if (opts.open && id === UNASSIGNED_SCOPE) throw new Error('問い（未解決）はプロジェクトを指定して追加してください');
      if (opts.fromKey !== undefined && (opts.from !== undefined || opts.fromText !== undefined)) throw new Error('--from-keyと--from・--from-textは同時に指定できません');
      // noneは「繰り返しを付けない」（AIの行を行動にするときに、元の行の繰り返しを引き継がない）。省くと、元の行の繰り返しを保つ。
      const rule = opts.repeat === undefined ? undefined : parseRepeat(opts.repeat);
      if (rule !== undefined && opts.due === undefined) throw new Error('繰り返し（--repeat）には期日（--due）が必要です');
      if (opts.firmness !== undefined && opts.due === undefined) throw new Error('期日の重み（--firmness）には期日（--due）が必要です');
      if ((opts.from === undefined) !== (opts.fromText === undefined)) throw new Error('--fromと--from-textは組で指定してください');
      if (opts.done && opts.from === undefined) throw new Error('--doneには、提案の行を示す--fromと--from-textが必要です（キーのある項目はitem resolveで完了にしてください）');
      let from: { input_id: string; text: string; key?: string } | undefined = opts.from !== undefined ? { input_id: opts.from, text: opts.fromText } : undefined;
      if (opts.fromKey !== undefined) {
        const found = (await readNowItems(vault, id))?.items.find(i => i.key === opts.fromKey);
        if (!found) throw new Error('NOWに該当する項目がありません。item listで確認してください');
        if (found.action) throw new Error('この項目は既に本人が追加した行動です');
        if (found.section !== 'next') throw new Error('行動にできるのは次の一手の項目です（未解決は行動にできません）');
        if (found.resolution) throw new Error('この項目は既に完了・解決か、誤りとして外しています');
        from = { input_id: found.input_id, text: found.text, key: found.key };
      }
      const body = text ?? from?.text;
      if (body === undefined) throw new Error('行動の文面を指定してください');
      // プロジェクト未定の置き場を指定したときは、プロジェクトを付けずに保存する（項目キーは置き場のもの）。
      const unassigned = id === UNASSIGNED_SCOPE;
      const result = await capture(c, {
        text: body,
        kind: 'action',
        project: unassigned ? undefined : id,
        source: 'cli',
        sourceEventId: opts.eventId,
        occurredAt: new Date().toISOString(),
        ...(opts.open ? { meta: { [ACTION_SECTION_KEY]: 'open' } } : {}),
        ...(from ? { meta: { action_from_input: from.input_id, action_from_text: from.text, ...(from.key ? { action_from_key: from.key } : {}) } } : {}),
        ...(opts.effort !== undefined ? { effort: opts.effort as ItemEffort } : {}),
        ...(opts.context !== undefined ? { contexts: opts.context as string[] } : {}),
        ...(opts.due !== undefined ? { due: opts.due as string } : {}),
        ...(rule !== undefined ? { repeat: rule } : {}),
        ...(opts.firmness !== undefined ? { firmness: opts.firmness as 'firm' | 'soft' } : {}),
        ...(opts.done ? { done: true } : {}),
      });
      // 同じ受付IDの再送で、別の内容の入力が記録されていれば項目キーを示さない（--event-idを付けて再送すると重複しない）。
      const saved = (await readInputs(c)).find(i => i.id === result.inputId);
      if (saved?.kind !== 'action' || saved.text !== body || saved.project !== (unassigned ? undefined : id) || actionSection(saved) !== section) throw new Error('同じ受付IDで別の内容が記録されています。--event-idを確認してください');
      const key = itemKey(id, section, result.inputId, body);
      await rebuildDashboard(c);
      // 期日を添えたときは、行動に効いている期日と繰り返しを示す（同じ受付IDの再送では、最初に付けたもののまま）。
      const schedule = opts.due === undefined ? undefined : (await readNowItems(vault, id))?.items.find(i => i.key === key)?.schedule;
      output({ ...result, projectId: id, itemKey: key, ...(opts.due === undefined ? {} : { due: schedule?.due ?? null, repeat: schedule?.repeat ? repeatLabel(repeatOfListed(schedule)!) : null, firmness: schedule?.firmness ? dueFirmnessLabels[schedule.firmness] : null }) });
    });
}

// 本人が追加した行動を、別のプロジェクト・プロジェクト未定へ移す。期日・手間の目安などの記録は移した先の行動へ写り、元の行動は元の一覧から外れる。
function moveCommand(item: Command, config: LoadConfig): void {
  item.command('move <project> <key> <to>').description(`本人が追加した行動を別の置き場へ移す（projectとtoはプロジェクトのIDか${UNASSIGNED_SCOPE}）。期日・見直す日・繰り返し・手間の目安・連絡待ち・「いつかやる」は移した先の行動に引き継ぐ。問い（未解決）は未解決のまま移し、選択肢も引き継ぐ（${UNASSIGNED_SCOPE}へは移せない）。戻すときは、移した先の行動をもう一度移す`)
    .option('--event-id <id>', '再送判定用ID（付けると、途中で止まった移動を同じIDで再送しても重複しない）')
    .requiredOption('--confirm', '行動と移す先を確認した本人による移動')
    .action(async (id, key, to, opts) => {
      const c = await config();
      const result = await moveAction(c, { from: id, itemKey: key, to, source: 'cli', sourceEventId: opts.eventId, occurredAt: new Date().toISOString() });
      await rebuildDashboard(c);
      output(result);
    });
}

function unfoldCommand(item: Command, config: LoadConfig): void {
  item.command('unfold <scope> <key>').description('ほぼ同じ行としてまとめた行を分けて、元の欄へ戻す（scopeはプロジェクトID・_unassigned・_policies、keyは項目一覧のfoldsのkeyか方針の候補ID）')
    .requiredOption('--confirm', 'まとめた行を確認した本人による操作')
    .action(async (scope, key, _opts) => {
      const c = await config();
      const result = await unfoldItem(c, { scope, key, text: '', source: 'cli', sourceEventId: `cli:${scope}:${key}:unfold` });
      await rebuildDashboard(c);
      output(result);
    });
}

// AIの候補を断る・戻す。複数のキーを並べると、まとめて1つの記録にする。
function declineCommands(item: Command, config: LoadConfig): void {
  const run = async (action: 'decline' | 'restore', scope: string, keys: string[]) => {
    const c = await config(), vault = new Vault(c), candidates = [...new Set(keys)].map(item_key => ({ project_id: scope, item_key }));
    // 直前がCLIの同じ依頼なら同じ受付IDで再送し、記録後の停止から回復する。
    const { records } = await readCandidateDeclines(vault), last = records.at(-1), before = records.at(-2)?.id ?? 'none', id = (previous: string) => `cli:${hash([action, scope, previous, ...candidates.map(t => t.item_key).sort()].join('\n'))}`;
    const repeated = last?.source === 'cli' && last.source_event_id === id(before);
    const result = await declineCandidates(c, { action, candidates, source: 'cli', sourceEventId: repeated ? id(before) : id(last?.id ?? 'none') });
    await rebuildDashboard(c);
    output(result);
  };
  item.command('decline <scope> <keys...>').description(`AIの候補（提案の行・AIが挙げた未解決・プロジェクト未定のメモの行）を「やらない」と断る（scopeはプロジェクトIDか${UNASSIGNED_SCOPE}。keyは\`item candidates\`で確認。${CANDIDATE_DECLINES_MAX}件までまとめて指定できる）。元のメモは変えず、次からの整理でAIが同じ候補を挙げないように渡す`)
    .requiredOption('--confirm', '候補を確認した本人による操作')
    .action(async (scope, keys, _opts) => run('decline', scope, keys));
  item.command('restore-candidate <scope> <keys...>').description('「やらない」と断った候補を元の欄へ戻す（keyは`item candidates`のdeclinedで確認）')
    .requiredOption('--confirm', '候補を確認した本人による操作')
    .action(async (scope, keys, _opts) => run('restore', scope, keys));
  item.command('candidates <scope>').description(`AIの候補と、「やらない」と断った候補をキー付きで表示（scopeはプロジェクトIDか${UNASSIGNED_SCOPE}）`)
    .action(async scope => {
      const items = await readNowItems(new Vault(await config()), scope);
      if (!items) throw new Error('NOW項目の記録がありません。cycleを実行してください');
      const rows = items.items.filter(i => !i.action && !i.resolution && (i.section === 'open' || scope === UNASSIGNED_SCOPE));
      output({ candidates: [...(items.proposals ?? []).map(p => ({ key: p.key, section: 'proposal', text: p.text, input_id: p.input_id })), ...rows.map(i => ({ key: i.key, section: i.section, text: i.text, input_id: i.input_id }))], declined: await allDeclined(await config(), scope) });
    });
}

function dismissHintCommand(item: Command, config: LoadConfig): void {
  item.command('dismiss-hint <project> <key> <input-id>').description('「片付いたかも」や関係しそうなメモ（AIの推定）が違うとき、そのメモからの候補を見送る（項目は未解決のまま）')
    .requiredOption('--confirm', '候補と引用を確認した本人による見送り')
    .action(async (id, key, inputId, _opts) => {
      const c = await config();
      const result = await dismissResolutionHint(c, { projectId: id, itemKey: key, inputId, source: 'cli', sourceEventId: await eventAfterUndos(new Vault(c), 'hint', `cli:${key}:${inputId}:dismiss-hint`) });
      await rebuildDashboard(c);
      output(result);
    });
}

/** 答え合わせの日の引数（YYYY-MM-DDか、今日からの月数「3m」）。 */
const checkOnArg = (value: string, today: string): string => dateOrMonthsArg('答え合わせの日', value, today);

function decisionCheckCommands(item: Command, config: LoadConfig): void {
  const check = item.command('decision-check').description('決めたことの答え合わせ: 解決にしたときに付けた答え合わせの日が来た決めごとを確かめ、よかった・まずかった・まだ分からないを残す（AIは評価しない）');
  check.command('list').description('まだ答えていない答え合わせ（答え合わせの日の古い順）。--answeredで答えたものを出す')
    .option('--answered', '答えた答え合わせを出す')
    .action(async (opts: { answered?: boolean }) => {
      const c = await config(), vault = new Vault(c);
      const resolutions = await readItemResolutions(vault), views = decisionCheckViews((await readDecisionChecks(vault)).records, resolutions, decisionsByResolution((await readItemOptions(vault)).records, resolutions), c);
      const today = todayIn(c);
      output((opts.answered ? views.answered : views.pending).map(v => ({ ...v, due: v.outcome === 'good' || v.outcome === 'bad' ? false : v.checkOn <= today })));
    });
  check.command('answer <resolution>').description('答え合わせに答える（解決の記録ID RES-…）。「まずかった」で元の問いを未解決に戻すときは item reopen を続けて使う')
    .addOption(new Option('--good', 'よかった').conflicts(['bad', 'unsure']))
    .addOption(new Option('--bad', 'まずかった').conflicts(['good', 'unsure']))
    .addOption(new Option('--unsure <date>', `まだ分からない。次に確かめる日（YYYY-MM-DDか1m・3m。明日から${DECISION_CHECK_MAX_DAYS}日以内）`).conflicts(['good', 'bad']))
    .option('--note <text>', `ひとこと（任意・1行${DECISION_CHECK_NOTE_CHARS}文字以内）`)
    .requiredOption('--confirm', '確かめた本人による答え')
    .action(async (resolution: string, opts: { good?: boolean; bad?: boolean; unsure?: string; note?: string }) => {
      const outcome: DecisionCheckOutcome | undefined = opts.good ? 'good' : opts.bad ? 'bad' : opts.unsure !== undefined ? 'unsure' : undefined;
      if (!outcome) throw new Error('--good・--bad・--unsure のどれかを指定してください');
      const c = await config(), vault = new Vault(c);
      const current = (await readDecisionChecks(vault)).records.filter(r => r.resolution === resolution).at(-1);
      if (!current) throw new Error('この解決の記録には答え合わせの日が付いていません（`ctx item decision-check list`で確かめてください）');
      const checkOn = opts.unsure !== undefined ? checkOnArg(opts.unsure, todayIn(c)) : undefined;
      const params = hash(JSON.stringify({ outcome, note: opts.note ?? null, checkOn: checkOn ?? null })).slice(0, 16);
      // 書いた後・HOMEを作り直す前に止まったコマンドを同じ指定でやり直したときは、先に書いた答えの受付IDを使う（二重に記録しない）。
      const event = current.source === 'cli' && current.source_event_id?.endsWith(`:${params}`) ? current.source_event_id : `cli:decision-check:${current.id}:${params}`;
      output(await answerDecisionCheck(c, { projectId: current.project_id, itemKey: current.item_key, resolutionId: resolution, outcome, ...(opts.note !== undefined ? { note: opts.note } : {}), ...(checkOn ? { checkOn } : {}), source: 'cli', sourceEventId: event }));
      await rebuildDashboard(c);
    });
}
