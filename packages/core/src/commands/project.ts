import { Option, type Command } from 'commander';
import { AREA_CHARS } from '../areas.js';
import { rebuildDashboard } from '../dashboard.js';
import { readProjectCatalog } from '../knowledge-scope.js';
import { setProjectArea, readProjectAreaChanges } from '../project-areas.js';
import { setProjectDefinition, editDefinition, normalizeDefinition, definitionErrorMessage, readProjectDefinitionChanges } from '../project-definition.js';
import { mergeProjects, unmergeProject, readProjectMerges } from '../project-merges.js';
import { listProjectCandidates, decideProject } from '../project-proposals.js';
import { setProjectStatus, projectStatuses, lifecycleOf, STATUS_NOTE_CHARS, STATUS_NOTE_LINES } from '../project-status.js';
import { addProject, mergeTargets, readProjects } from '../projects.js';
import { KEYWORD_HINT_MIN_MEMOS, KEYWORD_HINT_WINDOW_DAYS, buildKeywordHints, dismissKeywordHint, readKeywordHintDismissals } from '../project-keyword-hints.js';
import { readEffectiveInputs } from '../effective-inputs.js';
import { inspectPeople } from '../people.js';
import { MILESTONES_MAX, MILESTONE_NOTE_CHARS, MILESTONE_TITLE_CHARS, latestMilestones, milestoneSummary, milestoneSummaryLabel, readProjectMilestones, setProjectMilestones, type Milestone, type MilestoneDraft } from '../project-milestones.js';
import { METRICS_MAX, METRIC_NAME_CHARS, METRIC_NOTE_CHARS, METRIC_UNIT_CHARS, latestMetrics, metricSeries, metricSummaryLabel, projectMetricSummaries, readMetricValues, readProjectMetrics, setMetricValue, setProjectMetrics, type MetricDraft } from '../project-metrics.js';
import { CONCERNS_MAX, CONCERN_PREP_CHARS, CONCERN_SIGN_CHARS, CONCERN_TEXT_CHARS, concernDue, concernQuiet, concernWeights, latestConcerns, readProjectConcerns, setProjectConcerns, type ConcernClose, type ConcernDraft, type ConcernWeight } from '../project-concerns.js';
import { readNowItems } from '../item-resolutions.js';
import { Vault, hash } from '../storage.js';
import type { HubConfig } from '../types.js';
import { PROJECT_NOT_DOING_CHARS, PROJECT_NOT_DOING_MAX } from '../project-not-doing.js';
import { PROJECT_CURRENT_LINES, PROJECT_CURRENT_LINE_CHARS, effectiveProjectCurrent, readProjectCurrents, setProjectCurrent, splitProjectCurrent } from '../project-current.js';
import { cliEventId, collect, dateOrMonthsArg, outcomeArg, output, type LoadConfig, type RegisterCommand } from '../cli-shared.js';
import { todayIn } from '../day-rule.js';

/** project: 人によるプロジェクト管理（作成・状態・領域・節目・数字・懸念・定義の編集・統合・候補の採否）。 */
export const registerProject: RegisterCommand = (program, config) => {
  const project = program.command('project').description('人によるプロジェクト管理');
  addCommand(project, config);
  listCommand(project, config);
  statusCommand(project, config);
  areaCommand(project, config);
  milestoneCommand(project, config);
  metricCommand(project, config);
  concernCommand(project, config);
  currentCommand(project, config);
  editCommand(project, config);
  keywordHintsCommand(project, config);
  mergeCommand(project, config);
  unmergeCommand(project, config);
  candidatesCommands(project, config);
};

function addCommand(project: Command, config: LoadConfig): void {
  project.command('add <id>')
    .requiredOption('--title <text>', 'プロジェクト名')
    .option('--aliases <csv>', '別名、カンマ区切り')
    .option('--keywords <csv>', '検索語、カンマ区切り')
    .option('--outcome <text>', '望む結果（何をもって完了か。改行は\\nで書けます）')
    .option('--not-doing <text>', `やらないこと（1件ずつ、${PROJECT_NOT_DOING_MAX}件まで・1件${PROJECT_NOT_DOING_CHARS}文字まで。「— 理由」を添えられます。複数指定可）`, collect, [])
    .action(async (id, opts) => {
      const c = await config();
      const result = await addProject(c, {
        id,
        title: opts.title,
        aliases: opts.aliases?.split(',') ?? [],
        keywords: opts.keywords?.split(',') ?? [],
        ...(opts.outcome !== undefined ? { outcome: outcomeArg(opts.outcome) } : {}),
        ...(opts.notDoing.length ? { not_doing: opts.notDoing } : {}),
      });
      // HOMEのプロジェクト一覧へすぐ反映する（次のcycleを待たない）。
      await rebuildDashboard(c);
      output(result);
    });
}

function listCommand(project: Command, config: LoadConfig): void {
  project.command('list').description('定義・状態・確認用ハッシュを一覧')
    .action(async () => {
      const c = await config();
      const projects = await readProjects(c), catalog = await readProjectCatalog(new Vault(c));
      output(projects.map(p => ({ ...p, lifecycle: lifecycleOf(p), hash: catalog.find(x => x.id === p.id)?.hash })));
    });
}

function statusCommand(project: Command, config: LoadConfig): void {
  project.command('status <id>').description('本人の判断でプロジェクトを進行中・休止・完了に切り替える')
    .addOption(new Option('--set <status>', '新しい状態').choices([...projectStatuses]).makeOptionMandatory())
    .requiredOption('--hash <sha256>', 'project listで確認したproject.mdのハッシュ')
    .option('--note <text>', `締めのひとこと（休止・完了にするときだけ。休止なら再開するときの手がかり、完了なら結果と次に活かすこと。${STATUS_NOTE_LINES}行・${STATUS_NOTE_CHARS}文字以内。経緯・resume・アプリに出し、整理用のモデルへは渡さない。改行は\\nではなく、実際の改行で書く）`)
    .option('--resume-on <date>', `再開を考える日（休止にするときだけ。YYYY-MM-DD か 1m・3m のような月数。その日にHOMEと週次レビューに出る。自動では再開しない）`)
    .requiredOption('--confirm', '定義を確認した本人による変更')
    .action(async (id, opts) => {
      const c = await config();
      // 同じ確認内容の再実行は、記録後・定義書込前の停止からの回復として扱う（ひとことが違えば別の依頼として断る）。
      const result = await setProjectStatus(c, { projectId: id, status: opts.set, expectedHash: opts.hash, source: 'cli', sourceEventId: `cli:${id}:${opts.hash}:${opts.set}`, ...(opts.note !== undefined ? { note: opts.note } : {}), ...(opts.resumeOn !== undefined ? { resumeOn: dateOrMonthsArg('再開を考える日', opts.resumeOn, todayIn(c)) } : {}) });
      await rebuildDashboard(c);
      output(result);
    });
}

function areaCommand(project: Command, config: LoadConfig): void {
  project.command('area <id>').description('本人の判断でプロジェクトに領域（責任範囲。例: 仕事・家）を付ける・外す。HOMEと週次レビューで領域ごとにまとめて見る。AIは付けず、帰属の推定にも使わない')
    .option('--set <area>', `領域（${AREA_CHARS}文字以内）`)
    .option('--clear', '領域を外す')
    .requiredOption('--hash <sha256>', 'project listで確認したproject.mdのハッシュ')
    .requiredOption('--confirm', '定義を確認した本人による変更')
    .action(async (id, opts) => {
      if ((opts.set === undefined) === (opts.clear !== true)) throw new Error('--setか--clearのどちらかを指定してください');
      const c = await config(), area = opts.clear ? null : String(opts.set).normalize('NFC');
      // 同じ確認内容の再実行は、記録後・定義書込前の停止からの回復として扱う。外した後の付け直しなど、元へ戻した後の同じ変更は、別の操作として記録する。
      const history = (await readProjectAreaChanges(new Vault(c))).records.filter(change => change.project_id === id);
      const result = await setProjectArea(c, { projectId: id, area, expectedHash: opts.hash, source: 'cli', sourceEventId: cliEventId(`cli:${id}:${opts.hash}:area:${area ?? ''}`, history) });
      await rebuildDashboard(c);
      output(result);
    });
}

function milestoneCommand(project: Command, config: LoadConfig): void {
  project.command('milestone <id>').description(`プロジェクトの節目（途中の区切り。${MILESTONES_MAX}個まで）を見る・本人が置く。節目は順に越え、次の一手・未解決を節目に振り分けると（item milestone）、HOMEに今の節目までの残りが出る。AIは節目を作らず、越えたことにもしない。指定がなければ今の節目を示す`)
    .option('--add <title>', `節目を足す（${MILESTONE_TITLE_CHARS}文字以内。--atを省くと最後に足す）`)
    .option('--pass <milestone>', '節目を越えたと報告する（節目のIDか、1からの番号）')
    .option('--unpass <milestone>', '越えたことを取り消す')
    .option('--rename <milestone>', '節目の名前を変える（--titleと一緒に）')
    .option('--retarget <milestone>', '節目の目標日を変える（--targetと一緒に。noneで外す）')
    .option('--move <milestone>', '節目の順番を変える（--atと一緒に）')
    .option('--remove <milestone>', '節目を外す（振り分けていた項目は節目なしに戻る）')
    .option('--title <text>', '新しい名前')
    .option('--target <date>', '目標日（YYYY-MM-DD）')
    .option('--at <n>', '何番目に置くか（1から）')
    .option('--on <date>', '越えた日（YYYY-MM-DD。既定は今日）')
    .option('--note <text>', `越えたときのひとこと（1行${MILESTONE_NOTE_CHARS}文字以内）`)
    .option('--confirm', '節目を確認した本人による変更（変えるときに必要）')
    .action(async (id, opts) => {
      const c = await config(), vault = new Vault(c);
      const actions = ['add', 'pass', 'unpass', 'rename', 'retarget', 'move', 'remove'].filter(k => opts[k] !== undefined);
      if (actions.length > 1) throw new Error('節目の変更は1つずつ指定してください');
      const records = (await readProjectMilestones(vault)).records, latest = latestMilestones(records, id), current = latest?.milestones ?? [];
      const today = todayIn(c);
      if (!actions.length) {
        const items = (await readNowItems(vault, id))?.items ?? [], summary = milestoneSummary(current, items, today);
        output({ projectId: id, milestonesId: latest?.id ?? null, summary: summary ? milestoneSummaryLabel(summary) : null, milestones: current.map((m, n) => ({ number: n + 1, ...m, items: items.filter(i => i.milestone?.milestone === m.id && !i.resolution).length })) });
        return;
      }
      if (!opts.confirm) throw new Error('節目を変えるときは--confirmを指定してください');
      const action = actions[0]!;
      let picked: string | undefined;
      const pick = (ref: string): Milestone => {
        const found = /^\d+$/.test(ref) ? current[Number(ref) - 1] : current.find(m => m.id === ref);
        if (!found) throw new Error(`節目が見つかりません: ${ref}（ctx project milestone ${id} で番号とIDを確かめてください）`);
        picked = found.id;
        return found;
      };
      const position = (n: number) => { const at = Number(opts.at); if (!Number.isInteger(at) || at < 1 || at > n) throw new Error(`--atは1から${n}までの番号で指定してください`); return at - 1; };
      const drafts: MilestoneDraft[] = current.map(m => ({ id: m.id, title: m.title, target: m.target ?? null, passedOn: m.passed_on ?? null, note: m.note ?? null }));
      const index = (m: Milestone) => current.findIndex(x => x.id === m.id);
      if (action === 'add') {
        const draft: MilestoneDraft = { title: String(opts.add).normalize('NFC'), target: opts.target === undefined || opts.target === 'none' ? null : opts.target };
        drafts.splice(opts.at === undefined ? drafts.length : position(drafts.length + 1), 0, draft);
      } else {
        const m = pick(String(opts[action])), at = index(m), draft = drafts[at]!;
        if (action === 'pass') { draft.passedOn = opts.on ?? today; draft.note = opts.note ?? null; }
        else if (action === 'unpass') { draft.passedOn = null; draft.note = null; }
        else if (action === 'rename') { if (opts.title === undefined) throw new Error('--titleで新しい名前を指定してください'); draft.title = String(opts.title).normalize('NFC'); }
        else if (action === 'retarget') { if (opts.target === undefined) throw new Error('--targetで目標日を指定してください（外すときはnone）'); draft.target = opts.target === 'none' ? null : opts.target; }
        else if (action === 'move') { drafts.splice(at, 1); drafts.splice(position(drafts.length + 1), 0, draft); }
        else drafts.splice(at, 1);
      }
      // 同じ変更の再実行は、記録後・NOW再生成前の停止からの回復として扱う（前の記録がCLIの同じ変更なら、同じ受付IDで再送する）。
      // 番号で指した節目は、指した節目のIDで比べる（「1番目を外す」を続けて実行したときは、別の節目を外す別の変更になる）。
      const history = records.filter(r => r.project_id === id), event = cliEventId(`cli:${id}:milestone:${JSON.stringify([action, picked ?? opts[action], opts.title, opts.target, opts.at, opts.on, opts.note])}`, history);
      const resend = latest && latest.source === 'cli' && latest.source_event_id === event;
      // 今と同じ並びになる変更は、理由を示して断る（本人の見間違いのため。アプリからの重なった依頼とは違う）。
      const same = drafts.length === current.length && drafts.every((d, n) => { const m = current[n]!; return d.id === m.id && d.title === m.title && (d.target ?? undefined) === m.target && (d.passedOn ?? undefined) === m.passed_on && (d.note ?? undefined) === m.note; });
      if (!resend && same) throw new Error('節目は今と同じです');
      const result = resend
        ? await setProjectMilestones(c, { projectId: id, base: latest.base, milestones: latest.milestones.map(m => ({ id: m.id, title: m.title })), source: 'cli', sourceEventId: event })
        : await setProjectMilestones(c, { projectId: id, base: latest?.id ?? null, milestones: drafts, source: 'cli', sourceEventId: event });
      await rebuildDashboard(c);
      output(result);
    });
}

function metricCommand(project: Command, config: LoadConfig): void {
  project.command('metric <id>').description(`プロジェクトで追っている数字（${METRICS_MAX}つまで。原稿の枚数・通過率など）を見る・本人が置く・値を記録する。HOMEに今の値・目標・7日の変化・目標日に届く見込みが出る。AIは数字を作らず、メモから値を拾わない`)
    .option('--add <name>', `数字を足す（${METRIC_NAME_CHARS}文字以内）`)
    .option('--edit <metric>', '数字の名前・単位・目標・向きを変える（数字のIDか、1からの番号。--name・--unit・--target・--target-on・--downか--upと一緒に）')
    .option('--remove <metric>', '数字を外す（値の記録は残る）')
    .option('--record <metric>', '数字に値を記録する（--valueと一緒に。同じ日の値は書き直す）')
    .option('--unrecord <metric>', 'その日の値を取り消す（--onと一緒に）')
    .option('--name <text>', '新しい名前')
    .option('--unit <text>', `単位（${METRIC_UNIT_CHARS}文字以内。noneで外す）`)
    .option('--target <number>', '目標値（noneで外す）')
    .option('--target-on <date>', '目標日（YYYY-MM-DD。目標値が要る。noneで外す）')
    .option('--down', '減らしたい数字にする（既定は増やしたい数字）')
    .option('--up', '増やしたい数字にする')
    .option('--value <number>', '記録する値')
    .option('--on <date>', '値の日付（YYYY-MM-DD。既定は今日）')
    .option('--note <text>', `値に添えるひとこと（1行${METRIC_NOTE_CHARS}文字以内）`)
    .option('--confirm', '数字を確認した本人による変更（変えるときに必要）')
    .action(async (id, opts) => {
      const c = await config(), vault = new Vault(c), today = todayIn(c);
      const actions = ['add', 'edit', 'remove', 'record', 'unrecord'].filter(k => opts[k] !== undefined);
      if (actions.length > 1) throw new Error('数字の変更は1つずつ指定してください');
      if (!(await readProjects(c)).some(p => p.id === id)) throw new Error('プロジェクトが見つかりません');
      if (actions[0] === 'add' && opts.name !== undefined) throw new Error('足す数字の名前は--addに指定してください（--nameは--editと一緒に使います）');
      const definitions = (await readProjectMetrics(vault)).records, latest = latestMetrics(definitions, id), current = latest?.metrics ?? [];
      if (!actions.length) {
        const values = (await readMetricValues(vault)).records, summaries = projectMetricSummaries(definitions, values, id, today, c);
        output({ projectId: id, metricsId: latest?.id ?? null, metrics: summaries.map((s, n) => ({ number: n + 1, ...s.metric, summary: metricSummaryLabel(s), projected_on: s.projectedOn, on_track: s.onTrack, stale: s.stale, values: metricSeries(values, s.metric.id).slice(-12) })) });
        return;
      }
      if (!opts.confirm) throw new Error('数字を変えるときは--confirmを指定してください');
      if (opts.down && opts.up) throw new Error('--downと--upは同時に指定できません');
      const action = actions[0]!;
      const pick = (ref: string) => {
        const found = /^\d+$/.test(ref) ? current[Number(ref) - 1] : current.find(m => m.id === ref);
        if (!found) throw new Error(`数字が見つかりません: ${ref}（ctx project metric ${id} で番号とIDを確かめてください）`);
        return found;
      };
      const number = (value: string, label: string) => { const n = Number(value); if (value.trim() === '' || !Number.isFinite(n)) throw new Error(`${label}は数で指定してください`); return n; };
      if (action === 'record' || action === 'unrecord') {
        const metric = pick(String(opts[action]));
        if (action === 'record' && opts.value === undefined) throw new Error('--valueで記録する値を指定してください');
        if (action === 'unrecord' && opts.on === undefined) throw new Error('--onで取り消す日を指定してください');
        const result = await setMetricValue(c, { projectId: id, metric: metric.id, on: opts.on ?? today, value: action === 'record' ? number(String(opts.value), '値') : null, ...(action === 'record' && opts.note !== undefined ? { note: String(opts.note) } : {}), source: 'cli' });
        await rebuildDashboard(c);
        output(result);
        return;
      }
      const drafts: MetricDraft[] = current.map(m => ({ id: m.id, name: m.name, unit: m.unit ?? null, direction: m.direction, target: m.target ?? null, targetOn: m.target_on ?? null }));
      const apply = (d: MetricDraft) => {
        if (opts.name !== undefined) d.name = String(opts.name).normalize('NFC');
        if (opts.unit !== undefined) d.unit = opts.unit === 'none' ? null : String(opts.unit);
        if (opts.target !== undefined) d.target = opts.target === 'none' ? null : number(String(opts.target), '目標値');
        if (opts.targetOn !== undefined) d.targetOn = opts.targetOn === 'none' ? null : String(opts.targetOn);
        if (opts.down) d.direction = 'down';
        if (opts.up) d.direction = 'up';
      };
      if (action === 'add') { const d: MetricDraft = { name: String(opts.add).normalize('NFC'), direction: 'up' }; apply(d); drafts.push(d); }
      else if (action === 'edit') apply(drafts[current.indexOf(pick(String(opts.edit)))]!);
      else drafts.splice(current.indexOf(pick(String(opts.remove))), 1);
      const result = await setProjectMetrics(c, { projectId: id, base: latest?.id ?? null, metrics: drafts, source: 'cli' });
      await rebuildDashboard(c);
      output(result);
    });
}

function concernCommand(project: Command, config: LoadConfig): void {
  project.command('concern <id>').description(`プロジェクトの懸念（起きたら困ること。${CONCERNS_MAX}件まで）を見る・本人が置く・見直す。見直す日が来るとHOMEと週次レビューに出る。AIは懸念を作らず、閉じない`)
    .option('--add <text>', `懸念を足す（起きたら困ること。${CONCERN_TEXT_CHARS}文字以内）`)
    .option('--edit <concern>', '懸念を書き直す（懸念のIDか、1からの番号。--text・--sign・--prep・--weight・--review-onと一緒に）')
    .option('--remove <concern>', '懸念を外す（置いたのが誤りだったとき。経緯には載らない）')
    .option('--review <concern>', '見直して「まだある」とする（--review-onで次の見直す日を付け直せる）')
    .option('--occurred <concern>', '見直して「起きた」として閉じる（備えはHOMEに残らないので、次の一手は別に足す）')
    .option('--cleared <concern>', '見直して「もう心配ない」として閉じる')
    .option('--text <text>', '新しい文（起きたら困ること）')
    .option('--sign <text>', `兆し（何が見えたら危ないか。${CONCERN_SIGN_CHARS}文字以内。noneで外す）`)
    .option('--prep <text>', `備え（起きたらどうするか。${CONCERN_PREP_CHARS}文字以内。noneで外す）`)
    .addOption(new Option('--weight <weight>', '重さ（high: 大・medium: 中・low: 小。足すときの既定はmedium）').choices([...concernWeights]))
    .option('--review-on <date>', '見直す日（YYYY-MM-DD。noneで外す）')
    .option('--confirm', '懸念を確認した本人による変更（変えるときに必要）')
    .action(async (id, opts) => {
      const c = await config(), vault = new Vault(c), today = todayIn(c);
      const actions = ['add', 'edit', 'remove', 'review', 'occurred', 'cleared'].filter(k => opts[k] !== undefined);
      if (actions.length > 1) throw new Error('懸念の変更は1つずつ指定してください');
      if (!(await readProjects(c)).some(p => p.id === id)) throw new Error('プロジェクトが見つかりません');
      if (actions[0] === 'add' && opts.text !== undefined) throw new Error('足す懸念の文は--addに指定してください（--textは--editと一緒に使います）');
      const latest = latestConcerns((await readProjectConcerns(vault)).records, id), current = latest?.concerns ?? [];
      if (!actions.length) {
        output({ projectId: id, concernsId: latest?.id ?? null, concerns: current.map((x, n) => ({ number: n + 1, ...x, due: concernDue(x, today), quiet: concernQuiet(x, today) })) });
        return;
      }
      if (!opts.confirm) throw new Error('懸念を変えるときは--confirmを指定してください');
      const action = actions[0]!;
      if (['remove', 'occurred', 'cleared'].includes(action) && ['text', 'sign', 'prep', 'weight', 'reviewOn'].some(k => opts[k] !== undefined)) throw new Error('外す・閉じる懸念には--text・--sign・--prep・--weight・--review-onを指定できません');
      if (action === 'review' && ['text', 'sign', 'prep', 'weight'].some(k => opts[k] !== undefined)) throw new Error('見直しで変えられるのは--review-onだけです（書き直すときは--editを使います）');
      const pick = (ref: string) => {
        const found = /^\d+$/.test(ref) ? current[Number(ref) - 1] : current.find(x => x.id === ref);
        if (!found) throw new Error(`懸念が見つかりません: ${ref}（ctx project concern ${id} で番号とIDを確かめてください）`);
        return found;
      };
      const drafts: ConcernDraft[] = current.map(x => ({ id: x.id, text: x.text, sign: x.sign ?? null, prep: x.prep ?? null, weight: x.weight, reviewOn: x.review_on ?? null }));
      const apply = (d: ConcernDraft) => {
        if (opts.text !== undefined) d.text = String(opts.text).normalize('NFC');
        if (opts.sign !== undefined) d.sign = opts.sign === 'none' ? null : String(opts.sign);
        if (opts.prep !== undefined) d.prep = opts.prep === 'none' ? null : String(opts.prep);
        if (opts.weight !== undefined) d.weight = opts.weight as ConcernWeight;
        if (opts.reviewOn !== undefined) d.reviewOn = opts.reviewOn === 'none' ? null : String(opts.reviewOn);
      };
      const closed: ConcernClose[] = [];
      if (action === 'add') { const d: ConcernDraft = { text: String(opts.add).normalize('NFC'), weight: 'medium' }; apply(d); drafts.push(d); }
      else if (action === 'edit') apply(drafts[current.indexOf(pick(String(opts.edit)))]!);
      else if (action === 'review') { const d = drafts[current.indexOf(pick(String(opts.review)))]!; apply(d); d.reviewed = true; }
      else {
        const target = pick(String(opts[action]));
        drafts.splice(current.indexOf(target), 1);
        if (action !== 'remove') closed.push({ id: target.id, outcome: action === 'occurred' ? 'occurred' : 'cleared' });
      }
      const result = await setProjectConcerns(c, { projectId: id, base: latest?.id ?? null, concerns: drafts, ...(closed.length ? { closed } : {}), decidedAt: new Date().toISOString(), source: 'cli' });
      await rebuildDashboard(c);
      output(result);
    });
}

function currentCommand(project: Command, config: LoadConfig): void {
  project.command('current <id>').description(`プロジェクトの現在地を、本人が自分の言葉で書く（${PROJECT_CURRENT_LINES}行まで・1行${PROJECT_CURRENT_LINE_CHARS}文字以内）。NOWの現在地に、本人が書いたものとして日付付きで載る。前に書いたものは経緯に残る。AIは書かず、次の一手・未解決は変えない。指定がなければ今の現在地を示す`)
    .option('--line <text>', '現在地の1行（複数指定すると、指定した順に並べる）', collect, [])
    .option('--clear', '書いた現在地と、AIがまとめた下書きを下げる（書いた現在地は経緯に残る）')
    .option('--base <id>', '確かめた現在地の記録のID（今の記録と違えば書かない。省くと今の記録に続けて書く）')
    .option('--confirm', '現在地を確認した本人による変更（変えるときに必要）')
    .action(async (id, opts) => {
      const c = await config(), lines = opts.line as string[], projects = await readProjects(c);
      if (!projects.some(p => p.id === id)) throw new Error('プロジェクトが見つかりません');
      const current = effectiveProjectCurrent((await readProjectCurrents(new Vault(c))).records, projects, id);
      if (!lines.length && !opts.clear) { const draft = (await readNowItems(new Vault(c), id))?.current_draft; output({ projectId: id, currentId: current?.id ?? null, lines: current?.lines ?? [], writtenAt: current?.written_at ?? null, ...(draft ? { draft: { createdAt: draft.created_at, lines: draft.lines.map(l => ({ text: l.text, inputIds: l.input_ids })) } } : {}) }); return; }
      if (lines.length && opts.clear) throw new Error('--lineと--clearは同時に指定できません');
      if (lines.some(l => !splitProjectCurrent(l).length)) throw new Error('--lineが空です（下げるときは--clearを使います）');
      if (!opts.confirm) throw new Error('現在地を書くときは--confirmを指定してください');
      const result = await setProjectCurrent(c, { projectId: id, base: opts.base ?? current?.id ?? null, text: lines.join('\n'), writtenAt: new Date().toISOString(), source: 'cli' });
      await rebuildDashboard(c);
      output(result);
    });
}

function editCommand(project: Command, config: LoadConfig): void {
  project.command('edit <id>').description('本人の確認でプロジェクトの名前・別名・キーワード・望む結果・やらないことを書き換える（名前・別名・キーワード・望む結果を変えると、帰属未確定のメモは次のcycleで再関連付けの対象になる。やらないことは対象にしない）')
    .option('--title <text>', '新しい名前')
    .option('--outcome <text>', '新しい望む結果（何をもって完了か。改行は\\nで書けます）')
    .option('--clear-outcome', '望む結果を外す')
    .option('--add-not-doing <text>', `追加するやらないこと（${PROJECT_NOT_DOING_MAX}件まで・1件${PROJECT_NOT_DOING_CHARS}文字まで。「— 理由」を添えられます。複数指定可）`, collect, [])
    .option('--remove-not-doing <text>', '削除するやらないこと（今の行をそのまま。複数指定可）', collect, [])
    .option('--clear-not-doing', 'やらないことをすべて外す')
    .option('--add-alias <text>', '追加する別名（複数指定可）', collect, [])
    .option('--remove-alias <text>', '削除する別名（複数指定可）', collect, [])
    .option('--add-keyword <text>', '追加するキーワード（複数指定可）', collect, [])
    .option('--remove-keyword <text>', '削除するキーワード（複数指定可）', collect, [])
    .requiredOption('--hash <sha256>', 'project listで確認したproject.mdのハッシュ')
    .requiredOption('--confirm', '定義を確認した本人による変更')
    .action(async (id, opts) => {
      const c = await config(), current = (await readProjects(c)).find(p => p.id === id);
      if (!current) throw new Error('プロジェクトが見つかりません');
      if (opts.outcome !== undefined && opts.clearOutcome) throw new Error('--outcomeと--clear-outcomeは同時に指定できません');
      const outcome = opts.clearOutcome ? '' : opts.outcome !== undefined ? outcomeArg(opts.outcome) : undefined;
      if (opts.clearNotDoing && (opts.addNotDoing.length || opts.removeNotDoing.length)) throw new Error('--clear-not-doingと--add-not-doing・--remove-not-doingは同時に指定できません');
      const edited = editDefinition(
        { title: current.title, aliases: current.aliases, keywords: current.keywords, ...(current.outcome !== undefined ? { outcome: current.outcome } : {}), ...(current.not_doing ? { notDoing: current.not_doing } : {}) },
        { title: opts.title, addAliases: opts.addAlias, removeAliases: opts.removeAlias, addKeywords: opts.addKeyword, removeKeywords: opts.removeKeyword, ...(outcome !== undefined ? { outcome } : {}), addNotDoing: opts.addNotDoing, removeNotDoing: opts.removeNotDoing, clearNotDoing: opts.clearNotDoing === true },
      );
      // 望む結果を指定しないときは送らない（手で書いた望む結果を正規化で書き換えない）。
      if (outcome === undefined) delete edited.outcome;
      let next;
      try {
        next = normalizeDefinition(edited);
      } catch (error) {
        throw new Error(definitionErrorMessage(error));
      }
      // 同じ確認内容の再実行は、記録後・定義書込前の停止からの回復として扱う。元へ戻した後の同じ変更は、別の操作として記録する。
      const history = (await readProjectDefinitionChanges(new Vault(c))).filter(change => change.project_id === id);
      const result = await setProjectDefinition(c, { projectId: id, expectedHash: opts.hash, ...next, source: 'cli', sourceEventId: cliEventId(`cli:${id}:${opts.hash}:${hash(JSON.stringify(next))}`, history) });
      await rebuildDashboard(c);
      output({ ...result, definition: next });
    });
}

function keywordHintsCommand(project: Command, config: LoadConfig): void {
  project.command('keyword-hints <id>').description(`キーワードの候補を見る・本人が「候補にしない」を選ぶ。本人がプロジェクトを決めたメモのうち名前・別名・キーワードが本文に出てこないもの（直近${KEYWORD_HINT_WINDOW_DAYS}日）に、${KEYWORD_HINT_MIN_MEMOS}件以上出る語を、モデルを使わずに拾う。加えるときは project edit --add-keyword を使う。AIは候補を作らず、自動では加えない`)
    .option('--dismiss <term>', 'この語を候補にしない（どの端末でも次から出さない）')
    .option('--confirm', '候補を確認した本人による操作（--dismissに必要）')
    .action(async (id, opts) => {
      const c = await config(), vault = new Vault(c), projects = await readProjects(c), current = projects.find(p => p.id === id);
      if (!current) throw new Error('プロジェクトが見つかりません');
      if (opts.dismiss !== undefined) {
        if (!opts.confirm) throw new Error('--dismissには、候補を確認した本人であることを示す--confirmが必要です');
        const history = (await readKeywordHintDismissals(vault)).records.filter(r => r.project_id === id);
        output(await dismissKeywordHint(c, { projectId: id, term: opts.dismiss, source: 'cli', sourceEventId: cliEventId(`cli:keyword-hint:${id}:${hash(opts.dismiss)}`, history) }));
        return;
      }
      const hints = buildKeywordHints(c, { projects, effective: await readEffectiveInputs(c), people: (await inspectPeople(vault)).people, dismissals: (await readKeywordHintDismissals(vault)).records });
      // 統合済みのプロジェクトは統合先の候補を示す（候補は統合先にまとめて出す）。
      const target = mergeTargets(projects).get(id) ?? id, shown = projects.find(p => p.id === target) ?? current;
      output(hints.projects.find(p => p.project_id === target) ?? { project_id: target, title: shown.title, hints: [] });
    });
}

// 同じ引数での再実行（途中で止まった操作の回復）には、最後の記録と同じ受付IDを使う。
// 取り消した後にもう一度統合するときは定義が同じhashへ戻るため、最後の記録のIDを含めて別の操作にする。
async function mergeEventId(c: HubConfig, action: 'merge' | 'unmerge', from: string, into: string, fromHash: string, intoHash: string): Promise<string> {
  const last = (await readProjectMerges(new Vault(c))).filter(m => m.from_id === from).at(-1);
  if (last && last.source === 'cli' && last.source_event_id && last.action === action && last.into_id === into && last.from_before_hash === fromHash && last.into_before_hash === intoHash) return last.source_event_id;
  return `cli:${action}:${hash(JSON.stringify([from, into, fromHash, intoHash, last?.id ?? 'none']))}`;
}

function mergeCommand(project: Command, config: LoadConfig): void {
  project.command('merge <from>').description('同じものを指すプロジェクトを、本人の確認で統合先へまとめる（統合元の入力・完了報告・日付は統合先のものとして読み替える。原文と記録は動かさない）')
    .requiredOption('--into <id>', '統合先のプロジェクト')
    .requiredOption('--hash <sha256>', 'project listで確認した統合元のproject.mdのハッシュ')
    .requiredOption('--into-hash <sha256>', 'project listで確認した統合先のproject.mdのハッシュ')
    .requiredOption('--confirm', '2つの定義を確認した本人による統合')
    // 同じ確認内容の再実行は、記録後・定義書込前の停止からの回復として扱う。
    .action(async (id, opts) => {
      const c = await config();
      const result = await mergeProjects(c, { fromId: id, intoId: opts.into, fromHash: opts.hash, intoHash: opts.intoHash, source: 'cli', sourceEventId: await mergeEventId(c, 'merge', id, opts.into, opts.hash, opts.intoHash) });
      await rebuildDashboard(c);
      output(result);
    });
}

function unmergeCommand(project: Command, config: LoadConfig): void {
  project.command('unmerge <from>').description('統合を取り消し、統合元を統合前の状態へ戻す（統合で統合先へ足した別名・キーワードのうち残っているものを外す）')
    .requiredOption('--hash <sha256>', 'project listで確認した統合元のproject.mdのハッシュ')
    .requiredOption('--into-hash <sha256>', 'project listで確認した統合先のproject.mdのハッシュ')
    .requiredOption('--confirm', '2つの定義を確認した本人による取り消し')
    .action(async (id, opts) => {
      const c = await config(), from = (await readProjects(c)).find(p => p.id === id);
      if (!from) throw new Error('プロジェクトが見つかりません');
      // 統合先は定義から読む。取り消しの途中で止まった後の再実行では定義から消えているので、最後の統合の記録から求める。
      const into = from.merged_into ?? (await readProjectMerges(new Vault(c))).filter(m => m.from_id === id).at(-1)?.into_id;
      if (!into) throw new Error('このプロジェクトは統合されていません');
      const result = await unmergeProject(c, { fromId: id, intoId: into, fromHash: opts.hash, intoHash: opts.intoHash, source: 'cli', sourceEventId: await mergeEventId(c, 'unmerge', id, into, opts.hash, opts.intoHash) });
      await rebuildDashboard(c);
      output(result);
    });
}

/** candidates・approve・reject: AIが出したプロジェクト候補を確かめて採否を決める。 */
function candidatesCommands(project: Command, config: LoadConfig): void {
  project.command('candidates').action(async () => output(await listProjectCandidates(await config())));
  for (const action of ['approve', 'reject'] as const) {
    const command = project.command(`${action} <id>`)
      .requiredOption('--hash <sha256>', '確認した候補のハッシュ')
      .requiredOption('--token <token>', '候補の確認トークン')
      .requiredOption('--confirm', '候補詳細を読んだ人の明示確認');
    // 採用するときは、望む結果を本人が書き添えられる（AIの案には含めない）。
    if (action === 'approve') command.option('--outcome <text>', '作るプロジェクトの望む結果（改行は\\nで書けます）')
      .option('--not-doing <text>', '作るプロジェクトのやらないこと（1件ずつ。複数指定可）', collect, []);
    command.action(async (id, opts) => {
      const c = await config();
      const result = await decideProject(c, {
        candidateId: id,
        expectedHash: opts.hash,
        confirmationToken: opts.token,
        confirmed: opts.confirm,
        action,
        source: 'cli',
        sourceEventId: `cli:${id}:${action}`,
        ...(opts.outcome !== undefined ? { outcome: outcomeArg(opts.outcome) } : {}),
        ...(opts.notDoing?.length ? { notDoing: opts.notDoing } : {}),
      });
      // HOMEの確認待ちの候補へすぐ反映する（次のcycleを待たない）。
      await rebuildDashboard(c);
      output(result);
    });
  }
}
