import { Option, type Command } from 'commander';
import { ACTION_TEXT_CHARS } from '../actions.js';
import { rebuildDashboard } from '../dashboard.js';
import { setItemBlocks, readItemBlocks, ITEM_BLOCKS_MAX } from '../item-blocks.js';
import { setItemContexts, readItemContexts, CONTEXT_TAGS_MAX, CONTEXT_TAG_CHARS } from '../item-contexts.js';
import { setItemReferences, readItemReferences, ITEM_REFERENCES_MAX, type ItemReference } from '../item-references.js';
import { setItemEffort, readItemEfforts, itemEfforts, itemEffortLabels, type ItemEffort } from '../item-efforts.js';
import { setItemProgress, readItemProgress, effectiveProgress, PROGRESS_NOTE_CHARS, PROGRESS_STALE_DAYS, type ItemProgress } from '../item-progress.js';
import { readNowItems, readItemResolutions, activeResolutions, UNASSIGNED_SCOPE } from '../item-resolutions.js';
import { eventAfterUndos } from '../answer-undos.js';
import { setItemSchedule, readItemSchedules, activeSchedules, effectiveSchedules, completeOccurrence, readItemOccurrences, repeatLabel, todayIn, dueFirmnessLabels, REPEAT_EVERY_MAX, type DueFirmness, type RepeatRule } from '../item-schedules.js';
import { setItemSomeday, readItemSomedays, effectiveSomedays, type ItemSomeday } from '../item-somedays.js';
import { setItemSteps, readItemSteps, stepsLabel, ITEM_STEPS_MIN, ITEM_STEPS_MAX } from '../item-steps.js';
import { setItemWait, readItemWaits, effectiveWaits, WAIT_WHO_CHARS, type ItemWaiting } from '../item-waits.js';
import { WAIT_REPLIES_MAX, computeWaitReplies, dismissWaitReply } from '../item-wait-replies.js';
import { setItemAgenda, readItemAgendas } from '../item-agendas.js';
import { setItemPromise, readItemPromises, effectivePromises, PROMISE_UNDATED_DAYS, type ItemPromise } from '../item-promises.js';
import { setItemDelegation, readItemDelegations, effectiveDelegations, DELEGATION_NOTE_CHARS, DELEGATION_STALE_DAYS, DELEGATION_TO_CHARS, type ItemDelegation } from '../item-delegations.js';
import { listDelegated } from '../delegated-items.js';
import { answerItemQuestion, askItemQuestion, readItemQuestions } from '../item-questions.js';
import { QUESTION_ANSWER_CHARS, QUESTION_CHOICES_MAX, QUESTION_CHOICE_CHARS, QUESTION_TEXT_CHARS } from '../item-question-fields.js';
import { setItemOptions, readItemOptions, currentItemOptions, ITEM_OPTIONS_MAX, ITEM_OPTIONS_MIN, OPTION_LABEL_CHARS, OPTION_NOTE_CHARS, OPTIONS_UNDECIDED_DAYS, type ItemOption } from '../item-options.js';
import { setItemMilestone, readItemMilestones } from '../item-milestones.js';
import { latestMilestones, readProjectMilestones } from '../project-milestones.js';
import { keepItemRounds } from '../item-rounds.js';
import { rebuildPeople } from '../people.js';
import { findSecrets, secretSettings } from '../secrets.js';
import { SOMEDAY_REVIEW_DAYS } from '../someday.js';
import { Vault, hash } from '../storage.js';
import { output, type LoadConfig } from '../cli-shared.js';

/**
 * itemの下の、本人が項目に付ける印（期日・手間の目安・札・手順・連絡待ち・次に話すこと・頼まれたこと・AIに任せる・選択肢・節目・取りかかり中・先に済ませること・いつかやる・定例の回）。
 * どの印も、直前の記録を受付IDに含め、直前がCLIの同じ内容なら同じ受付IDで再送して記録後の停止から回復する。
 */
export function registerItemMarkCommands(item: Command, config: LoadConfig): void {
  scheduleCommand(item, config);
  effortCommand(item, config);
  contextsCommand(item, config);
  referencesCommand(item, config);
  stepsCommand(item, config);
  waitCommand(item, config);
  waitReplyCommand(item, config);
  agendaCommand(item, config);
  promiseCommand(item, config);
  delegateCommand(item, config);
  questionCommands(item, config);
  optionsCommand(item, config);
  milestoneCommand(item, config);
  progressCommand(item, config);
  afterCommand(item, config);
  somedayCommand(item, config);
  roundCommands(item, config);
}

const WEEKDAY_CODES = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
/** 定例の繰り返しの指定。daily・weekly・monthly、N日・N週・Nか月ごと（例: 14d・2w・3m）、曜日（weekdaysは平日、またはmon,wed,friのようにコンマ区切り）。noneで外す。 */
export function parseRepeat(value: string): RepeatRule | null {
  value = value.trim().toLowerCase();
  if (value === 'none') return null;
  if (value === 'weekdays') return { unit: 'week', every: 1, weekdays: [1, 2, 3, 4, 5] };
  const days = value.split(',').map(d => WEEKDAY_CODES.indexOf(d.trim()) + 1);
  if (days.every(d => d > 0)) {
    if (new Set(days).size !== days.length) throw new Error('繰り返しの曜日が重なっています');
    return { unit: 'week', every: 1, weekdays: [...days].sort((a, b) => a - b) };
  }
  const named: Record<string, RepeatRule> = { daily: { unit: 'day', every: 1 }, weekly: { unit: 'week', every: 1 }, monthly: { unit: 'month', every: 1 } };
  if (Object.hasOwn(named, value)) return named[value]!;
  const m = /^(\d{1,2})([dwm])$/.exec(value), every = m ? Number(m[1]) : 0;
  if (!m || every < 1 || every > REPEAT_EVERY_MAX) throw new Error(`繰り返しはdaily・weekly・monthly・none、1〜${REPEAT_EVERY_MAX}の数とd・w・m（例: 14d・2w・3m）、または曜日（weekdays・mon,wed,fri）で指定してください`);
  return { unit: m[2] === 'd' ? 'day' : m[2] === 'w' ? 'week' : 'month', every };
}

function scheduleCommand(item: Command, config: LoadConfig): void {
  item.command('schedule <project> <key>').description('項目に期日・次に見直す日・繰り返しを付ける（noneで外す。指定しなかったものは今のものを保つ）')
    .option('--due <date>', '期日（YYYY-MM-DD、またはnone）')
    .option('--review <date>', '次に見直す日（YYYY-MM-DD、またはnone）。この日まではHOMEの一覧でたたむ')
    .option('--repeat <rule>', '定例の繰り返し（daily・weekly・monthly・14d・2w・3m、曜日はweekdays（平日）・mon,wed,friなど、またはnone）。期日が必要')
    .option('--firm', '期日を「必ず」（人や外部と約束した締め切り）にする。HOMEの期日の欄の先頭に出す')
    .option('--soft', '期日を「目安」（自分で決めた日）にする。過ぎたらHOMEでは1行にまとめる')
    .addOption(new Option('--firmness <value>', '期日の重みを外す（none）').choices(['none']))
    .option('--clear', '期日・見直す日・繰り返し・重みをすべて外す')
    .requiredOption('--confirm', '項目を確認した本人による操作')
    .action(async (id, key, opts) => {
      const firmnessGiven = [opts.firm, opts.soft, opts.firmness].filter(x => x !== undefined).length;
      if (firmnessGiven > 1) throw new Error('--firm・--soft・--firmness noneはどれか1つを指定してください');
      if (opts.clear && (opts.due !== undefined || opts.review !== undefined || opts.repeat !== undefined || firmnessGiven)) throw new Error('--clearと--due・--review・--repeat・--firm・--soft・--firmnessは同時に指定できません');
      if (!opts.clear && opts.due === undefined && opts.review === undefined && opts.repeat === undefined && !firmnessGiven) throw new Error('--due・--review・--repeat・--firm・--soft・--firmness・--clearのいずれかを指定してください');
      const firmness: DueFirmness | null | undefined = opts.firm ? 'firm' : opts.soft ? 'soft' : opts.firmness === 'none' ? null : undefined;
      const rule = opts.repeat === undefined ? undefined : parseRepeat(opts.repeat);
      const c = await config(), vault = new Vault(c), records = (await readItemSchedules(vault)).records, list = (await readNowItems(vault, id))?.items ?? [];
      // 指定しなかった欄は、項目に今効いている日付（文面を直す前・引き継いだ記録を含む）から保つ。NOWから外れた記録はその記録から。
      const current = (list.some(i => i.key === key) ? effectiveSchedules(records, id, list, activeResolutions(await readItemResolutions(vault), id)).byKey.get(key) : undefined) ?? activeSchedules(records, id).get(key);
      const pick = (value: string | undefined, kept: string | null) => value === undefined ? kept : value === 'none' ? null : value;
      const due = opts.clear ? null : pick(opts.due, current?.due ?? null), reviewAfter = opts.clear ? null : pick(opts.review, current?.review_after ?? null);
      // 直前がCLIの同じ内容なら同じ受付IDで再送し、記録後の停止から回復する。
      if (firmness && !due) throw new Error('必ず・目安には期日が必要です（--dueで付けてください）');
      const tag = (rule === undefined ? 'keep' : rule === null ? 'none' : `${rule.every}${rule.unit}${rule.weekdays?.join('') ?? ''}`) + (firmness === undefined ? '' : `-${firmness ?? 'nofirm'}`);
      const last = records.filter(r => r.project_id === id && r.item_key === key).at(-1);
      const event = last && last.source === 'cli' && last.due === due && last.review_after === reviewAfter && last.source_event_id?.endsWith(`:${tag}`) ? last.source_event_id : `cli:${key}:schedule:${due ?? '-'}:${reviewAfter ?? '-'}:${last?.id ?? 'none'}:${tag}`;
      // CLIで指定した繰り返しはそのとおりにする（weeklyは曜日の指定も外す。欄を省くと、本体は今の曜日を保つため）。
      const requested = rule && !rule.weekdays ? { ...rule, weekdays: null } : rule;
      const result = await setItemSchedule(c, { projectId: id, itemKey: key, due, reviewAfter, ...(opts.clear ? { repeat: null } : requested !== undefined ? { repeat: requested } : {}), ...(opts.clear ? { firmness: null } : firmness !== undefined ? { firmness } : {}), source: 'cli', sourceEventId: event });
      await rebuildDashboard(c);
      const saved = (await readItemSchedules(vault)).records.find(r => r.id === result.scheduleId);
      output({ ...result, due, review_after: reviewAfter, repeat: saved?.repeat ? repeatLabel(saved.repeat) : null, firmness: saved?.firmness ? dueFirmnessLabels[saved.firmness] : null });
    });
}

function effortCommand(item: Command, config: LoadConfig): void {
  item.command('effort <project> <key>').description(`項目に手間の目安を付ける（${itemEfforts.map(e => `${e}=${itemEffortLabels[e]}`).join('、')}。noneで外す）。空いた時間に合う項目を選ぶ手掛かりにする。AIは推測しない`)
    .addOption(new Option('--set <effort>', '手間の目安').choices([...itemEfforts, 'none']).makeOptionMandatory())
    .requiredOption('--confirm', '項目を確認した本人による操作')
    .action(async (id, key, opts) => {
      const c = await config(), vault = new Vault(c);
      const effort = opts.set === 'none' ? null : opts.set as ItemEffort;
      // 直前の記録を含めて受付IDにする。直前がCLIの同じ内容なら同じ受付IDで再送し、記録後の停止から回復する。
      const last = (await readItemEfforts(vault)).records.filter(r => r.project_id === id && r.item_key === key).at(-1);
      const event = last && last.source === 'cli' && last.effort === effort && last.source_event_id ? last.source_event_id : `cli:${key}:effort:${effort ?? 'none'}:${last?.id ?? 'none'}`;
      const result = await setItemEffort(c, { projectId: id, itemKey: key, effort, source: 'cli', sourceEventId: event });
      await rebuildDashboard(c);
      output({ ...result, effort });
    });
}

function contextsCommand(item: Command, config: LoadConfig): void {
  item.command('contexts <project> <key> [tags...]').description(`項目の場所・道具の札（例: 家・外出先・PC・電話）を、指定した札の全体に置き換える（${CONTEXT_TAGS_MAX}個まで・1つ${CONTEXT_TAG_CHARS}文字以内）。今いる場所や手元の道具でできる項目を選ぶ手掛かりにする。AIは付けない`)
    .option('--clear', '札をすべて外す')
    .requiredOption('--confirm', '項目を確認した本人による操作')
    .action(async (id, key, tags: string[], opts) => {
      if (opts.clear && tags.length) throw new Error('--clearと札は同時に指定できません');
      if (!opts.clear && !tags.length) throw new Error('札か--clearを指定してください');
      const c = await config(), vault = new Vault(c), contexts = opts.clear ? null : tags;
      // 直前の記録を含めて受付IDにする。直前がCLIの同じ内容なら同じ受付IDで再送し、記録後の停止から回復する。
      const same = (a: string[] | null) => a === null ? contexts === null : contexts !== null && a.join('\n') === contexts.join('\n');
      const last = (await readItemContexts(vault)).records.filter(r => r.project_id === id && r.item_key === key).at(-1);
      const event = last && last.source === 'cli' && same(last.contexts) && last.source_event_id ? last.source_event_id : `cli:${key}:contexts:${last?.id ?? 'none'}:${contexts === null ? 'none' : hash(contexts.join('\n')).slice(0, 16)}`;
      const result = await setItemContexts(c, { projectId: id, itemKey: key, contexts, source: 'cli', sourceEventId: event });
      await rebuildDashboard(c);
      output({ ...result, contexts: contexts ?? [] });
    });
}

function referencesCommand(item: Command, config: LoadConfig): void {
  const collect = (value: string, previous: string[] = []) => [...previous, value];
  item.command('refs <project> <key>').description(`次の一手・未解決に、取りかかるときに見る資料（記録・URL）を添える。指定した資料の全体に置き換える（${ITEM_REFERENCES_MAX}件まで、記録を先・URLを後に並べる。今添えている同じ資料の名前は引き継ぐ）。URLの中身は取得せず、NOWには件数だけを示す。AIは付けない`)
    .option('--input <id>', '資料にする記録の入力ID（メモ・作業要約。繰り返し指定できる）', collect)
    .option('--url <url>', '資料にするURL（http・https。繰り返し指定できる）', collect)
    .option('--clear', '資料をすべて外す')
    .requiredOption('--confirm', '項目を確認した本人による操作')
    .action(async (id, key, opts: { input?: string[]; url?: string[]; clear?: boolean }) => {
      const given: ItemReference[] = [...(opts.input ?? []).map(input_id => ({ kind: 'input' as const, input_id })), ...(opts.url ?? []).map(url => ({ kind: 'url' as const, url }))];
      if (opts.clear && given.length) throw new Error('--clearと資料は同時に指定できません');
      if (!opts.clear && !given.length) throw new Error('--input・--urlか--clearを指定してください');
      const c = await config(), vault = new Vault(c);
      // CLIでは名前を付けられないので、今添えている同じ資料（アプリで名前を付けたもの）の名前は引き継ぐ。
      const current = (await readNowItems(vault, id))?.items.find(i => i.key === key)?.references ?? [];
      const titled = (r: ItemReference) => { const same = current.find(x => x.kind === r.kind && (x.kind === 'input' ? x.input_id === (r as { input_id?: string }).input_id : x.url === (r as { url?: string }).url)); return same?.title ? { ...r, title: same.title } : r; };
      const references = opts.clear ? null : given.map(titled), body = references === null ? null : JSON.stringify(references);
      // 直前の記録を含めて受付IDにする。直前がCLIの同じ内容なら同じ受付IDで再送し、記録後の停止から回復する。
      const last = (await readItemReferences(vault)).records.filter(r => r.project_id === id && r.item_key === key).at(-1);
      const same = last !== undefined && (last.references === null ? body === null : body === JSON.stringify(last.references));
      const event = last && last.source === 'cli' && same && last.source_event_id ? last.source_event_id : `cli:${key}:refs:${last?.id ?? 'none'}:${body === null ? 'none' : hash(body).slice(0, 16)}`;
      const result = await setItemReferences(c, { projectId: id, itemKey: key, references, source: 'cli', sourceEventId: event });
      await rebuildDashboard(c);
      output({ ...result, references: references ?? [] });
    });
}

function stepsCommand(item: Command, config: LoadConfig): void {
  item.command('steps <project> <key> [steps...]').description(`大きな次の一手を手順（${ITEM_STEPS_MIN}〜${ITEM_STEPS_MAX}個・1つ${ACTION_TEXT_CHARS}文字以内）に分ける。手順を指定すると全体を置き換えて最初からにし、--nextで今の手順を終えて次へ進め、--backで1つ戻す。NOW・HOMEには今の1歩だけが出る。AIは手順を作らない`)
    .option('--next', '今の手順を終えて次へ進める')
    .option('--back', '終えた手順を1つ戻す')
    .option('--clear', '手順を外す')
    .requiredOption('--confirm', '項目を確認した本人による操作')
    .action(async (id, key, steps: string[], opts) => {
      const modes = [steps.length > 0, opts.next === true, opts.back === true, opts.clear === true].filter(Boolean).length;
      if (modes !== 1) throw new Error('手順・--next・--back・--clearのどれか1つを指定してください');
      const c = await config(), vault = new Vault(c), items = (await readNowItems(vault, id))?.items ?? [], current = items.find(i => i.key === key)?.steps;
      let value: { items: string[]; done: number } | null;
      if (opts.clear) value = null;
      else if (steps.length) value = { items: steps.map(s => s.trim()), done: 0 };
      else {
        if (!current) throw new Error('この項目には手順がありません。先に手順を指定してください');
        const done = current.done + (opts.next ? 1 : -1);
        if (done < 0) throw new Error('まだ手順を1つも終えていません');
        if (done > current.items.length) throw new Error('手順はすべて終えています。項目を完了にするか、手順を付け直してください');
        value = { items: current.items, done };
      }
      // 直前の記録を含めて受付IDにする。直前がCLIの同じ内容なら同じ受付IDで再送し、記録後の停止から回復する。
      const last = (await readItemSteps(vault)).records.filter(r => r.project_id === id && r.item_key === key).at(-1), same = JSON.stringify(last?.steps ?? null) === JSON.stringify(value);
      const event = last && last.source === 'cli' && same && last.source_event_id ? last.source_event_id : `cli:${key}:steps:${last?.id ?? 'none'}:${hash(JSON.stringify(value)).slice(0, 16)}`;
      const result = await setItemSteps(c, { projectId: id, itemKey: key, steps: value, source: 'cli', sourceEventId: event });
      await rebuildDashboard(c);
      output({ ...result, steps: value, current: value ? stepsLabel(value) : null });
    });
}

function waitCommand(item: Command, config: LoadConfig): void {
  item.command('wait <project> <key>').description(`項目に「連絡待ち」の印を付ける（人に頼んだこと・返事を待っていること）。印を付けた項目はHOMEの「次の一手」から外れ、「連絡待ち」にまとまる。見直す日（schedule --review）が来ると「次の一手」の先頭に確認として出る。AIは付けない`)
    .option('--who <name>', `待っている相手（任意・${WAIT_WHO_CHARS}文字以内。HOMEとアプリにだけ示し、NOWとモデルへ渡す資料には載せない）`)
    .option('--no-who', '相手を外す')
    .option('--since <date>', '頼んだ日（YYYY-MM-DD。既定は、印が付いていれば今の頼んだ日、なければ今日）')
    .option('--clear', '印を外して元の欄へ戻す')
    .requiredOption('--confirm', '項目を確認した本人による操作')
    .action(async (id, key, opts) => {
      if (opts.clear && (opts.who !== undefined || opts.since !== undefined)) throw new Error('--clearと--who・--sinceは同時に指定できません');
      const c = await config(), vault = new Vault(c), records = (await readItemWaits(vault)).records;
      // 既に印が付いている項目では、省いた相手・頼んだ日は今の印のままにする（相手だけ変えても待った日数を数え直さない）。
      const list = (await readNowItems(vault, id))?.items ?? [], current = list.some(i => i.key === key) ? effectiveWaits(records, id, list, activeResolutions(await readItemResolutions(vault), id)).get(key) : undefined;
      const who = opts.who === false ? undefined : opts.who !== undefined ? String(opts.who) : current?.who;
      const waiting: ItemWaiting | null = opts.clear ? null : { ...(who !== undefined ? { who } : {}), since: opts.since ?? current?.since ?? todayIn(c.timezone) };
      // 直前の記録を含めて受付IDにする。直前がCLIの同じ内容なら同じ受付IDで再送し、記録後の停止から回復する（受付IDには相手の名前ではなく、内容の短いハッシュを入れる）。
      const tag = waiting ? hash(JSON.stringify(waiting)).slice(0, 16) : 'none';
      const last = records.filter(r => r.project_id === id && r.item_key === key).at(-1);
      const event = last && last.source === 'cli' && last.source_event_id?.startsWith(`cli:${key}:wait:${tag}:`) ? last.source_event_id : `cli:${key}:wait:${tag}:${last?.id ?? 'none'}`;
      const result = await setItemWait(c, { projectId: id, itemKey: key, waiting, source: 'cli', sourceEventId: event });
      await rebuildDashboard(c);
      output({ ...result, waiting });
    });
}

// 連絡待ちの「返事が来たかも」。印を外す・完了は item wait --clear・item resolve を使う。
function waitReplyCommand(item: Command, config: LoadConfig): void {
  const reply = item.command('wait-reply').description(`連絡待ちの「返事が来たかも」: 相手の名前と項目の語が出てくる、頼んだ日より後のメモ（モデルを使わずに拾う。${WAIT_REPLIES_MAX}件まで）。返事が来ていれば item wait --clear（印を外す）か item resolve（完了）、違えば dismiss`);
  reply.command('list').description('今の候補（HOMEの「連絡待ち」の先頭と同じ。項目キー・根拠のメモID・抜き書き）を表示する。記録は書かない')
    .action(async () => {
      const c = await config();
      output((await computeWaitReplies(c, new Vault(c))).replies.replies);
    });
  reply.command('dismiss <project> <key>').description('候補を「違う」として見送る（その項目とそのメモの組だけ。別のメモが来れば再び出す。印は変えない）')
    .requiredOption('--input <input-id>', '根拠のメモのID（wait-reply listで確認）')
    .requiredOption('--confirm', '候補を確認した本人による操作')
    .action(async (id, key, opts) => {
      const c = await config();
      const result = await dismissWaitReply(c, { projectId: id, itemKey: key, inputId: opts.input, source: 'cli', sourceEventId: await eventAfterUndos(new Vault(c), 'wait-reply', `cli:${key}:wait-reply:${opts.input}`) });
      await rebuildDashboard(c);
      output(result);
    });
}

function promiseCommand(item: Command, config: LoadConfig): void {
  item.command('promise <project> <key>').description(`項目に「頼まれたこと」の印を付ける（人から頼まれて、自分が返すもの）。HOMEの「頼まれたこと」にまとまり、期日を過ぎたものが先頭に出る。登録した人を相手にすると、その人の画面（40_people/<id>/SUMMARY.md）の先頭にも載る。返すと言った日は期日（schedule）で付ける。頼まれて${PROMISE_UNDATED_DAYS}日たっても期日のないものは週次レビューに出る。相手はNOWとモデルへ渡す資料には載せない。AIは付けない`)
    .option('--person <id>', '頼んだ相手（ctx person addで登録した人のID）')
    .option('--who <name>', `頼んだ相手の名前（登録していない人。${WAIT_WHO_CHARS}文字以内）`)
    .option('--since <date>', '頼まれた日（YYYY-MM-DD。既定は、印が付いていれば今の頼まれた日、なければ今日）')
    .option('--clear', '印を外す（断った・ほかの人に渡したとき。返したら完了にする）')
    .requiredOption('--confirm', '項目を確認した本人による操作')
    .action(async (id, key, opts) => {
      if (opts.clear && (opts.person !== undefined || opts.who !== undefined || opts.since !== undefined)) throw new Error('--clearと--person・--who・--sinceは同時に指定できません');
      if (opts.person !== undefined && opts.who !== undefined) throw new Error('--personか--whoのどちらか一方を指定してください');
      const c = await config(), vault = new Vault(c), records = (await readItemPromises(vault)).records;
      // 既に印が付いている項目では、省いた相手・頼まれた日は今の印のままにする。
      const list = (await readNowItems(vault, id))?.items ?? [], current = list.some(i => i.key === key) ? effectivePromises(records, id, list, activeResolutions(await readItemResolutions(vault), id)).get(key) : undefined;
      const from = opts.person !== undefined ? { person: String(opts.person) } : opts.who !== undefined ? { who: String(opts.who) } : current?.person !== undefined ? { person: current.person } : current?.who !== undefined ? { who: current.who } : undefined;
      if (!opts.clear && !from) throw new Error('--personか--whoで頼んだ相手を指定してください');
      const promise: ItemPromise | null = opts.clear ? null : { since: opts.since ?? current?.since ?? todayIn(c.timezone), ...from };
      // 受付IDには相手の名前ではなく、内容の短いハッシュを入れる。
      const tag = promise ? hash(JSON.stringify(promise)).slice(0, 16) : 'none';
      const last = records.filter(r => r.project_id === id && r.item_key === key).at(-1);
      const event = last && last.source === 'cli' && last.source_event_id?.startsWith(`cli:${key}:promise:${tag}:`) ? last.source_event_id : `cli:${key}:promise:${tag}:${last?.id ?? 'none'}`;
      const result = await setItemPromise(c, { projectId: id, itemKey: key, promise, source: 'cli', sourceEventId: event });
      await rebuildDashboard(c);
      // 人の画面の「この人に頼まれていること」をすぐに直す（cycleを待たない）。
      await rebuildPeople(c);
      output({ ...result, promise });
    });
}

function delegateCommand(item: Command, config: LoadConfig): void {
  item.command('delegate <project> <key>').description(`項目に「AIに任せる」の印を付ける（調査・下書き・コード修正など、AIエージェントに頼める作業）。HOMEの「次の一手」の「AIに任せた」にまとまり、エージェントはMCPのcontexthub_delegated（ctx item delegated）で一覧を受け取る。エージェントが作業要約で項目を名指しすると最後に動いた日が残り、${DELEGATION_STALE_DAYS}日動きがないと週次レビューに出る。自動で作業を始める仕組みではない。AIは付けない`)
    .option('--to <name>', `任せる相手のAI（任意・${DELEGATION_TO_CHARS}文字以内。codex・Claude Codeなど）`)
    .option('--no-to', '相手を外す')
    .option('--note <text>', `頼むときのひとこと（任意・1行${DELEGATION_NOTE_CHARS}文字以内。エージェントに渡し、NOWとモデルへ渡す資料には載せない）`)
    .option('--no-note', 'ひとことを外す')
    .option('--since <date>', '任せた日（YYYY-MM-DD。既定は、印が付いていれば今の任せた日、なければ今日）')
    .option('--clear', '印を外す（自分でやる・任せるのをやめるとき）')
    .requiredOption('--confirm', '項目を確認した本人による操作')
    .action(async (id, key, opts) => {
      if (opts.clear && (opts.to !== undefined || opts.note !== undefined || opts.since !== undefined)) throw new Error('--clearと--to・--note・--sinceは同時に指定できません');
      const c = await config(), vault = new Vault(c), records = (await readItemDelegations(vault)).records;
      // 既に印が付いている項目では、省いた相手・ひとこと・任せた日は今の印のままにする。
      const list = (await readNowItems(vault, id))?.items ?? [], current = list.some(i => i.key === key) ? effectiveDelegations(records, id, list, activeResolutions(await readItemResolutions(vault), id)).get(key) : undefined;
      const to = opts.to === false ? undefined : opts.to !== undefined ? String(opts.to) : current?.to;
      const note = opts.note === false ? undefined : opts.note !== undefined ? String(opts.note) : current?.note;
      const delegation: ItemDelegation | null = opts.clear ? null : { since: opts.since ?? current?.since ?? todayIn(c.timezone), ...(to !== undefined ? { to } : {}), ...(note !== undefined ? { note } : {}) };
      const tag = delegation ? hash(JSON.stringify(delegation)).slice(0, 16) : 'none';
      const last = records.filter(r => r.project_id === id && r.item_key === key).at(-1);
      const event = last && last.source === 'cli' && last.source_event_id?.startsWith(`cli:${key}:delegate:${tag}:`) ? last.source_event_id : `cli:${key}:delegate:${tag}:${last?.id ?? 'none'}`;
      const result = await setItemDelegation(c, { projectId: id, itemKey: key, delegation, source: 'cli', sourceEventId: event });
      await rebuildDashboard(c);
      output({ ...result, delegation });
    });
  item.command('delegated').description('本人が「AIに任せる」の印を付けた、片付いていない項目の一覧（MCPのcontexthub_delegatedと同じ。任せた日の古い順）')
    .option('--project <id>', 'このプロジェクトの項目だけにする（プロジェクト未定の行動は _unassigned）')
    .option('--to <name>', '任せる相手がこの名前の項目と、相手を決めていない項目だけにする')
    .action(async (opts) => {
      output(await listDelegated(await config(), { ...(opts.project !== undefined ? { projectId: String(opts.project) } : {}), ...(opts.to !== undefined ? { to: String(opts.to) } : {}) }));
    });
}

/** AIからの質問を残す・答える。どちらも直前の質問の記録を受付IDに含め、停止した後の同じ操作は再生成だけを行う。 */
function questionCommands(item: Command, config: LoadConfig): void {
  /** 項目の最後の質問の記録と、同じ内容の再実行で同じになる受付ID。 */
  const eventFor = async (vault: Vault, id: string, key: string, tag: string) => {
    const last = (await readItemQuestions(vault)).records.filter(r => r.project_id === id && r.item_key === key).at(-1);
    return last && last.source === 'cli' && last.source_event_id?.startsWith(`cli:${key}:${tag}:`) ? last.source_event_id : `cli:${key}:${tag}:${last?.id ?? 'none'}`;
  };
  item.command('question <project> <key> <text>').description(`「AIに任せる」の印を付けた項目に、任されたAIの質問を本人が代わりに1つ残す（AIはMCPのcontexthub_ask_ownerを使う。1行${QUESTION_TEXT_CHARS}文字以内。秘密情報らしい文字列は断る）。HOMEの「AIからの質問」とアプリに出て、本人の答えはctx item delegatedで受け取る。答えが付くまで次の質問は残せない`)
    .option('--choice <text...>', `答えの候補（任意・${QUESTION_CHOICES_MAX}つまで、1つ${QUESTION_CHOICE_CHARS}文字以内）`)
    .option('--tool <name>', '質問するAIのツール名（codex・claude-codeなど）')
    .action(async (id, key, text, opts) => {
      const c = await config(), choices = opts.choice as string[] | undefined;
      if ([text, ...(choices ?? [])].some(v => findSecrets(String(v), secretSettings(c)).length)) throw new Error('秘密情報らしい文字列が含まれています。除いてから指定してください');
      const event = await eventFor(new Vault(c), id, key, `question:${hash(JSON.stringify([text, choices ?? []])).slice(0, 16)}`);
      const result = await askItemQuestion(c, { projectId: id, itemKey: key, question: text, ...(choices ? { choices } : {}), ...(opts.tool !== undefined ? { by: String(opts.tool) } : {}), source: 'cli', sourceEventId: event });
      await rebuildDashboard(c);
      output(result);
    });
  item.command('answer <project> <key> [text]').description(`AIからの質問に答える（${QUESTION_ANSWER_CHARS}文字以内）。答えは任されたAIが次に一覧を読んだときに渡り、項目の詳細の経緯に残る。もう一度実行すると答えを書き直せる。項目の状態・期日・印は変わらない`)
    .option('--dismiss', '答えずに質問を取り下げる')
    .option('--question-id <id>', '答える質問のID（item delegatedのask_id。既定は今の質問）')
    .requiredOption('--confirm', '質問を確認した本人による操作')
    .action(async (id, key, text, opts) => {
      if ((text === undefined) !== !!opts.dismiss) throw new Error('答えか--dismissのどちらか1つを指定してください');
      const c = await config(), vault = new Vault(c), answer = opts.dismiss ? null : String(text);
      const questionId = opts.questionId ?? (await readNowItems(vault, id))?.items.find(i => i.key === key)?.question?.ask_id;
      if (questionId === undefined) throw new Error('この項目にAIからの質問はありません。ctx item delegatedで確かめてください');
      const event = await eventFor(vault, id, key, `answer:${questionId}:${answer === null ? 'dismiss' : hash(answer).slice(0, 16)}`);
      const result = await answerItemQuestion(c, { projectId: id, itemKey: key, questionId, answer, source: 'cli', sourceEventId: event });
      await rebuildDashboard(c);
      output(result);
    });
}

/** 選択肢の指定（「名前|良い点|気になる点」。良い点・気になる点は省ける。空の欄は付けない）。 */
export function parseOption(value: string): ItemOption {
  const [label = '', pros = '', cons = '', ...rest] = value.split('|').map(v => v.trim());
  if (rest.length) throw new Error('選択肢は「名前|良い点|気になる点」の形で指定してください');
  return { label, ...(pros ? { pros } : {}), ...(cons ? { cons } : {}) };
}

function optionsCommand(item: Command, config: LoadConfig): void {
  item.command('options <project> <key>').description(`未解決に選択肢を並べる（「AとBのどちらにするか」を比べて決めるため。${ITEM_OPTIONS_MIN}〜${ITEM_OPTIONS_MAX}個）。決めるときは item resolve --choose で選んだ選択肢の名前を添えると、経緯に「◯◯にした」と見送った案が残る。並べて${OPTIONS_UNDECIDED_DAYS}日たっても決めていないものは週次レビューに出る。選択肢はNOWとモデルへ渡す資料には載せない（NOWには件数だけ）。AIは並べない`)
    .option('--option <spec>', `選択肢（「名前|良い点|気になる点」。名前${OPTION_LABEL_CHARS}文字・良い点と気になる点は各${OPTION_NOTE_CHARS}文字以内で省ける。並べる順に繰り返す。変更後の全体を指定する）`, (v: string, all: ItemOption[] = []) => [...all, parseOption(v)])
    .option('--clear', '選択肢を外す（比べるのをやめるとき。決めたら item resolve --choose で解決にする）')
    .requiredOption('--confirm', '項目を確認した本人による操作')
    .action(async (id, key, opts: { option?: ItemOption[]; clear?: boolean }) => {
      if (Boolean(opts.clear) === (opts.option !== undefined)) throw new Error('--optionか--clearのどちらか一方を指定してください');
      const c = await config(), vault = new Vault(c), records = (await readItemOptions(vault)).records;
      const options = opts.clear ? null : opts.option!;
      // 受付IDには選択肢の中身ではなく、内容の短いハッシュを入れる。
      const tag = options ? hash(JSON.stringify(options)).slice(0, 16) : 'none';
      const last = records.filter(r => r.project_id === id && r.item_key === key).at(-1);
      const event = last && last.source === 'cli' && last.source_event_id?.startsWith(`cli:${key}:options:${tag}:`) ? last.source_event_id : `cli:${key}:options:${tag}:${last?.id ?? 'none'}`;
      const result = await setItemOptions(c, { projectId: id, itemKey: key, options, source: 'cli', sourceEventId: event });
      await rebuildDashboard(c);
      output({ ...result, options: (await currentItemOptions(vault, id, key)) ?? null });
    });
}

function agendaCommand(item: Command, config: LoadConfig): void {
  item.command('agenda <project> <key>').description('項目を、登録した人と「次に話すこと」にする（その人に会ったときに聞く・伝えること）。その人の画面（40_people/<id>/SUMMARY.md）の先頭にまとまる。相手はNOWとモデルへ渡す資料には載せない')
    .option('--person <id>', '話す相手（ctx person addで登録した人のID）')
    .option('--clear', '印を外す（話し終えたとき）')
    .requiredOption('--confirm', '項目を確認した本人による操作')
    .action(async (id, key, opts) => {
      if (Boolean(opts.clear) === (opts.person !== undefined)) throw new Error('--personか--clearのどちらか一方を指定してください');
      const c = await config(), vault = new Vault(c);
      const person: string | null = opts.clear ? null : String(opts.person);
      // 直前の記録を含めて受付IDにする。直前がCLIの同じ内容で、まだ項目一覧に反映されていない（記録後に停止した）ときだけ同じ受付IDで再送し、再生成だけを行う。
      // 項目一覧に反映済みの記録は、今効いている印とは限らない（文面を直して戻した項目は、別のキーの印を引き継ぐ）ため、再送には使わない。
      const last = (await readItemAgendas(vault)).records.filter(r => r.project_id === id && r.item_key === key).at(-1);
      const item = (await readNowItems(vault, id))?.items.find(i => i.key === key), shown = item && !item.resolution ? item.agenda : undefined;
      const unreflected = !!last && (person === null ? !!shown && last.id > shown.id : last.id !== shown?.id && (!shown || last.id > shown.id));
      const resend = !!last && unreflected && last.source === 'cli' && last.person === person && !!last.source_event_id;
      // 今と同じ印を重ねて指定したときは、理由を示して断る（アプリからの重なった依頼とは違い、本人の見間違いのため）。
      if (!resend && item && !item.resolution && (shown?.person ?? null) === person) throw new Error(person === null ? 'この項目に外す「次に話すこと」はありません' : 'この項目には既に同じ相手の「次に話すこと」が付いています');
      const event = resend ? last.source_event_id! : `cli:${key}:agenda:${person ?? 'none'}:${last?.id ?? 'none'}`;
      const result = await setItemAgenda(c, { projectId: id, itemKey: key, person, source: 'cli', sourceEventId: event });
      await rebuildDashboard(c);
      // 人の画面の「次に話すこと」をすぐに直す（cycleを待たない）。
      await rebuildPeople(c);
      output({ ...result, person });
    });
}

function milestoneCommand(item: Command, config: LoadConfig): void {
  item.command('milestone <project> <key>').description('次の一手・未解決をプロジェクトの節目（ctx project milestone）に振り分ける。HOMEに今の節目までの残りが出る。プロジェクト未定の行には付けられない。AIは振り分けない')
    .option('--milestone <milestone>', '振り分ける節目（節目のIDか、1からの番号。越えた節目は選べない）')
    .option('--clear', '振り分けを外す（節目なしに戻す）')
    .requiredOption('--confirm', '項目を確認した本人による操作')
    .action(async (id, key, opts) => {
      if (Boolean(opts.clear) === (opts.milestone !== undefined)) throw new Error('--milestoneか--clearのどちらか一方を指定してください');
      const c = await config(), vault = new Vault(c);
      const milestones = latestMilestones((await readProjectMilestones(vault)).records, id)?.milestones ?? [];
      const ref = opts.clear ? null : String(opts.milestone);
      const milestone = ref === null ? null : /^\d+$/.test(ref) ? milestones[Number(ref) - 1]?.id ?? ref : ref;
      if (milestone !== null && !/^MS-/.test(milestone)) throw new Error(`節目が見つかりません: ${ref}（ctx project milestone ${id} で番号とIDを確かめてください）`);
      // 次に話すことと同じく、直前の記録がCLIの同じ内容で、まだ項目一覧に反映されていないときだけ同じ受付IDで再送する。
      const last = (await readItemMilestones(vault)).records.filter(r => r.project_id === id && r.item_key === key).at(-1);
      const item = (await readNowItems(vault, id))?.items.find(i => i.key === key), shown = item && !item.resolution ? item.milestone : undefined;
      const unreflected = !!last && (milestone === null ? !!shown && last.id > shown.id : last.id !== shown?.id && (!shown || last.id > shown.id));
      const resend = !!last && unreflected && last.source === 'cli' && last.milestone === milestone && !!last.source_event_id;
      if (!resend && item && !item.resolution && (shown?.milestone ?? null) === milestone) throw new Error(milestone === null ? 'この項目は、どの節目にも入っていません' : 'この項目は、既にこの節目に入っています');
      const event = resend ? last.source_event_id! : `cli:${key}:milestone:${milestone ?? 'none'}:${last?.id ?? 'none'}`;
      const result = await setItemMilestone(c, { projectId: id, itemKey: key, milestone, source: 'cli', sourceEventId: event });
      await rebuildDashboard(c);
      output({ ...result, milestone });
    });
}

function progressCommand(item: Command, config: LoadConfig): void {
  item.command('progress <project> <key>').description(`次の一手に「取りかかり中」の印を付ける（数日かけて進めている項目）。印を付けた項目はHOMEの「次の一手」の先頭の「取りかかり中」にまとまり、${PROGRESS_STALE_DAYS}日更新がないと週次レビューとふりかえりに出る。--noteでどこまで進んだかを書き直せる。AIは付けない`)
    .option('--note <text>', `どこまで進んだかのひとこと（任意・1行${PROGRESS_NOTE_CHARS}文字以内。HOMEとアプリにだけ示し、NOWとモデルへ渡す資料には載せない）`)
    .option('--no-note', 'ひとことを外す')
    .option('--since <date>', '始めた日（YYYY-MM-DD。既定は、印が付いていれば今の始めた日、なければ今日）')
    .option('--clear', '印を外して、ふつうの次の一手に戻す')
    .requiredOption('--confirm', '項目を確認した本人による操作')
    .action(async (id, key, opts) => {
      if (opts.clear && (opts.note !== undefined || opts.since !== undefined)) throw new Error('--clearと--note・--sinceは同時に指定できません');
      const c = await config(), vault = new Vault(c), records = (await readItemProgress(vault)).records;
      // 既に印が付いている項目では、省いたひとこと・始めた日は今の印のままにする（ひとことだけ書き直しても始めた日を変えない）。
      const list = (await readNowItems(vault, id))?.items ?? [], current = list.some(i => i.key === key) ? effectiveProgress(records, id, list, activeResolutions(await readItemResolutions(vault), id), c.timezone).get(key) : undefined;
      const note = opts.note === false ? undefined : opts.note !== undefined ? String(opts.note).trim() : current?.note;
      if (typeof opts.note === 'string' && !note) throw new Error('ひとことが空です。ひとことを外すときは--no-noteを指定してください');
      const progress: ItemProgress | null = opts.clear ? null : { since: opts.since ?? current?.since ?? todayIn(c.timezone), ...(note ? { note } : {}) };
      // 直前の記録を含めて受付IDにする。直前がCLIの同じ内容なら同じ受付IDで再送し、記録後の停止から回復する（受付IDにはひとことではなく、内容の短いハッシュを入れる）。
      const tag = progress ? hash(JSON.stringify(progress)).slice(0, 16) : 'none';
      const last = records.filter(r => r.project_id === id && r.item_key === key).at(-1);
      const event = last && last.source === 'cli' && last.source_event_id?.startsWith(`cli:${key}:progress:${tag}:`) ? last.source_event_id : `cli:${key}:progress:${tag}:${last?.id ?? 'none'}`;
      const result = await setItemProgress(c, { projectId: id, itemKey: key, progress, source: 'cli', sourceEventId: event });
      await rebuildDashboard(c);
      output({ ...result, progress });
    });
}

function afterCommand(item: Command, config: LoadConfig): void {
  item.command('after <project> <key>').description(`項目に「先に済ませること」を付ける（別の項目が済むまで手を付けられない）。先の項目が残っている間はHOMEの「次の一手」から外れて「先待ち」にまとまり、すべて片付くと「動けるようになった項目」に出る。付けられるのはプロジェクトの項目だけ。AIは付けない`)
    .option('--on <items...>', `先に済ませる項目（<置き場>:<キー>。置き場はプロジェクトIDか${UNASSIGNED_SCOPE}。1〜${ITEM_BLOCKS_MAX}件、ctx item listで確認）`)
    .option('--clear', '印を外して、ふつうの次の一手に戻す')
    .requiredOption('--confirm', '項目を確認した本人による操作')
    .action(async (id, key, opts) => {
      if (!!opts.clear === !!opts.on?.length) throw new Error('--onか--clearのどちらか一方を指定してください');
      const after: { projectId: string; itemKey: string }[] | null = opts.clear ? null : (opts.on as string[]).map(ref => {
        const at = ref.lastIndexOf(':');
        if (at < 1) throw new Error(`先の項目は<置き場>:<キー>で指定してください: ${ref}`);
        return { projectId: ref.slice(0, at), itemKey: ref.slice(at + 1) };
      });
      const c = await config(), vault = new Vault(c), records = (await readItemBlocks(vault)).records;
      // 直前の記録を含めて受付IDにする。直前がCLIの同じ内容なら同じ受付IDで再送し、記録後の停止から回復する。
      const tag = after ? hash(JSON.stringify(after)).slice(0, 16) : 'none';
      const last = records.filter(r => r.project_id === id && r.item_key === key).at(-1);
      const event = last && last.source === 'cli' && last.source_event_id?.startsWith(`cli:${key}:after:${tag}:`) ? last.source_event_id : `cli:${key}:after:${tag}:${last?.id ?? 'none'}`;
      const result = await setItemBlocks(c, { projectId: id, itemKey: key, after, source: 'cli', sourceEventId: event });
      await rebuildDashboard(c);
      output({ ...result, after });
    });
}

function somedayCommand(item: Command, config: LoadConfig): void {
  item.command('someday <project> <key>').description(`項目を「いつかやる」へ移す（今はやらないが残しておく）。移した項目はHOMEの「次の一手」の一覧・件数・期日の欄から外れ、「いつかやる」の一覧で${SOMEDAY_REVIEW_DAYS}日ごとに見直す。AIは移さない`)
    .option('--keep', '見直したが今は始めない（そのまま）。移した日は変えず、見直した日を今日にする')
    .option('--clear', '元の欄へ戻す（始める）')
    .requiredOption('--confirm', '項目を確認した本人による操作')
    .action(async (id, key, opts) => {
      if (opts.keep && opts.clear) throw new Error('--keepと--clearは同時に指定できません');
      const c = await config(), vault = new Vault(c), records = (await readItemSomedays(vault)).records, today = todayIn(c.timezone);
      const list = (await readNowItems(vault, id))?.items ?? [], current = list.some(i => i.key === key) ? effectiveSomedays(records, id, list, activeResolutions(await readItemResolutions(vault), id)).get(key) : undefined;
      if (opts.keep && !current) throw new Error('この項目は「いつかやる」にありません。item listで確かめてください');
      const someday: ItemSomeday | null = opts.clear ? null : opts.keep ? { since: current!.since, reviewed: today } : { since: today };
      // 直前の記録を含めて受付IDにする。直前がCLIの同じ内容なら同じ受付IDで再送し、記録後の停止から回復する。
      const tag = someday ? `${someday.since}:${someday.reviewed ?? someday.since}` : 'none';
      const last = records.filter(r => r.project_id === id && r.item_key === key).at(-1);
      const event = last && last.source === 'cli' && last.source_event_id?.startsWith(`cli:${key}:someday:${tag}:`) ? last.source_event_id : `cli:${key}:someday:${tag}:${last?.id ?? 'none'}`;
      const result = await setItemSomeday(c, { projectId: id, itemKey: key, someday, source: 'cli', sourceEventId: event });
      await rebuildDashboard(c);
      output({ ...result, someday });
    });
}

/** done-round・skip-round: 定例の項目の今回を完了・見送りにし、期日を次の回へ進める。 */
function roundCommands(item: Command, config: LoadConfig): void {
  for (const action of ['done', 'skip'] as const) {
    item.command(`${action}-round <project> <key>`).description(action === 'done' ? '定例の項目の今回を完了にし、期日を次の回へ進める（項目は残る）' : '定例の項目の今回だけを見送り、期日を次の回へ進める')
      .requiredOption('--confirm', '項目と期日を確認した本人による報告')
      .action(async (id, key) => {
        const c = await config(), vault = new Vault(c), list = (await readNowItems(vault, id))?.items ?? [];
        // 今の回はNOWではなく日付の記録から決める（次の回の記録を作った後、NOWの再生成の前に停止しても、記録どおりの回を示す）。
        const current = list.find(i => i.key === key) ? effectiveSchedules((await readItemSchedules(vault)).records, id, list, activeResolutions(await readItemResolutions(vault), id)).byKey.get(key) : undefined;
        if (!current?.due || !current.repeat) throw new Error('この項目には繰り返しが付いていません。item listで確かめてください');
        // 直前の回の記録がCLIの同じ回・同じ操作で、次の回の日付をまだ作れていなければ（記録後の停止）、同じ受付IDで再送して続きを作る。
        const due = current.due, last = (await readItemOccurrences(vault, { undone: true })).records.filter(o => o.project_id === id && o.item_key === key).at(-1);
        const resume = last && last.source === 'cli' && last.due === due && last.action === action && last.source_event_id && (await vault.read(`90_system/item-schedules/${last.schedule_id}.json`)) === undefined;
        const event = resume ? last.source_event_id! : `cli:${key}:round:${due}:${action}:${last?.id ?? 'none'}`;
        const result = await completeOccurrence(c, { projectId: id, itemKey: key, action, due, source: 'cli', sourceEventId: event });
        await rebuildDashboard(c);
        output(result);
      });
  }
  item.command('round-keep <project> <key>').description('続いていない定例を「そのまま」にする（間隔も繰り返しも変えず、この後の回だけで判断し直す）')
    .requiredOption('--confirm', '定例の続き具合を確認した本人による報告')
    .action(async (id, key) => {
      const c = await config(), vault = new Vault(c);
      // 新しい回の記録がないまま二度実行しても記録を増やさない（この項目の最後の回の記録で受付IDを決める）。
      const lastRound = (await readItemOccurrences(vault, { raw: true })).records.filter(o => o.project_id === id && o.item_key === key).at(-1);
      const result = await keepItemRounds(c, { projectId: id, itemKey: key, source: 'cli', sourceEventId: `cli:${key}:round-keep:${lastRound?.id ?? 'none'}` });
      await rebuildDashboard(c);
      output(result);
    });
}
