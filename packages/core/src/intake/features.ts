import { workActions } from '../work/service.js';
import { ITEM_RELATIONS_LISTED } from '../item-relations.js';
import { SCREEN_STATE_DAYS, screenStatePath } from '../screen-state.js';
import { currentDraftSettings } from '../current-draft-settings.js';
import { UNASSIGNED_SCOPE } from '../item-resolutions.js';
import { itemEfforts } from '../item-efforts.js';
import { EFFORT_HOURS, dueLoadSettings } from '../item-load.js';
import { FIRM_CROWDED } from '../item-schedules.js';
import { GOALS_MAX, GOAL_DONE_WHEN_CHARS, GOAL_NOTE_CHARS, GOAL_PROJECTS_MAX, GOAL_QUIET_DAYS, GOAL_SPAN_DAYS_MAX, GOAL_TITLE_CHARS } from '../goals.js';
import { WORKED_ITEMS_MAX, WORKED_QUOTE_CHARS, workedStates } from '../worked-items.js';
import { CONTEXT_TAGS_MAX, CONTEXT_TAG_CHARS, CONTEXT_VOCABULARY_MAX } from '../item-contexts.js';
import { SOMEDAY_REVIEW_DAYS } from '../someday.js';
import { PROJECT_RESUME_MAX_DAYS, PROJECT_RESUME_MONTHS } from '../project-resumes.js';
import { PROJECT_OUTCOME_CHARS, PROJECT_OUTCOME_LINES } from '../projects.js';
import { PROJECT_NOT_DOING_CHARS, PROJECT_NOT_DOING_MAX } from '../project-not-doing.js';
import { ITEM_TITLE_CHARS } from '../item-titles.js';
import { ORGANIZE_AUTO_RETRY_HOURS } from '../organize-retries.js';
import { ASK_QUESTION_CHARS } from '../ask.js';
import { RESEARCH_QUESTION_CHARS, researchSettings } from '../research.js';
import { DEFAULT_MAX_BACKDATE_DAYS } from '../happened.js';
import { PROJECT_CURRENT_LINES, PROJECT_CURRENT_LINE_CHARS, PROJECT_CURRENT_STALE_DAYS } from '../project-current.js';
import { ACTION_TEXT_CHARS, actionSections } from '../actions.js';
import { ITEM_STEPS_MIN, ITEM_STEPS_MAX } from '../item-steps.js';
import { AREA_CHARS, AREA_VOCABULARY_MAX } from '../areas.js';
import { REFERENCE_TITLE_CHARS } from '../reference-marks.js';
import { FILE_NAME_BYTES, maxFileBytes } from '../attachments.js';
import { PROGRESS_NOTE_CHARS, PROGRESS_LIMIT, PROGRESS_STALE_DAYS } from '../item-progress.js';
import { ITEM_BLOCKS_MAX } from '../item-blocks.js';
import { ITEM_REFERENCES_MAX, ITEM_REFERENCE_URL_CHARS } from '../item-references.js';
import { DAY_NOTE_CHARS, DAY_NOTE_LINES, DAY_CLOSE_BACK_DAYS } from '../day-closes.js';
import { STATUS_NOTE_CHARS, STATUS_NOTE_LINES } from '../project-status.js';
import type { Vault } from '../storage.js';
import type { HubConfig } from '../types.js';
import { intakeOperationNames } from './operations/index.js';
import { MILESTONES_MAX, MILESTONE_NOTE_CHARS, MILESTONE_TITLE_CHARS } from '../project-milestones.js';
import { PROMISE_RETURNED_DAYS, PROMISE_UNDATED_DAYS } from '../item-promises.js';
import { DECIDED_CHARS, DECISION_REASON_CHARS, ITEM_OPTIONS_MAX, ITEM_OPTIONS_MIN, OPTION_LABEL_CHARS, OPTION_NOTE_CHARS, OPTIONS_UNDECIDED_DAYS } from '../item-options.js';
import { QUESTION_ANSWER_CHARS, QUESTION_ANSWER_LINES, QUESTION_CHOICE_CHARS, QUESTION_CHOICES_MAX, QUESTION_TEXT_CHARS } from '../item-question-fields.js';
import { DELEGATION_NOTE_CHARS, DELEGATION_STALE_DAYS, DELEGATION_TO_CHARS } from '../item-delegations.js';
import { WAIT_WHO_CHARS } from '../item-waits.js';
import { WAIT_REPLIES_MAX, waitRepliesPath } from '../item-wait-replies.js';
import { CONCERNS_MAX, CONCERN_PREP_CHARS, CONCERN_QUIET_DAYS, CONCERN_SIGN_CHARS, CONCERN_TEXT_CHARS } from '../project-concerns.js';
import { LOOKING_BACK_OFFSETS, LOOKING_BACK_PER_DAY } from '../looking-back.js';
import { METRICS_MAX, METRIC_CHANGE_DAYS, METRIC_NAME_CHARS, METRIC_NOTE_CHARS, METRIC_STALE_DAYS, METRIC_TREND_DAYS, METRIC_UNIT_CHARS, METRIC_VALUE_MAX } from '../project-metrics.js';
import { EXCERPT_MIN_LETTERS, EXCERPT_NOTE_CHARS, EXCERPT_QUOTE_CHARS } from '../record-excerpts.js';
import { DECISIONS_LISTED_MAX, DECISIONS_RECENT, decisionMarkActions, decisionsPath } from '../decisions.js';
import { PERIOD_LONG_PROGRESS_DAYS, PERIOD_MONTH_ENTRY_DAYS, PERIOD_NOTE_CHARS, PERIOD_NOTE_LINES, PERIOD_YEAR_ENTRY, periodsDir } from '../period-review.js';
import { MEMO_SPLIT_PARTS_MAX, memoSplitDir } from '../memo-splits.js';
import { mixedMemosPath } from '../memo-split-actions.js';
import { PREFERENCES_MAX_BYTES, TODAY_TEXT_CHARS } from '../client-preferences.js';
import { DAY_START_MAX } from '../day-rule.js';
import { answerUndoKinds } from '../answer-undos.js';
import { CANDIDATE_DECLINES_MAX } from '../candidate-declines.js';
import { DECISION_CHECK_HOME_LIMIT, DECISION_CHECK_MAX_DAYS, DECISION_CHECK_NOTE_CHARS, DECISION_CHECK_PRESET_MONTHS, DECISION_CHECK_RECENT, decisionCheckOutcomes } from '../item-decision-checks.js';
import { REVISIT_HOME_LIMIT, REVISIT_NOTE_CHARS, REVISIT_OVERDUE_DAYS } from '../record-revisits.js';

/**
 * 端末が、この本体の受け付ける依頼の種類と、メモの任意の欄を知るための一覧。対応前の本体に送ると拒否される依頼や欄を、
 * 端末が出さずに済むようにする（ファイルがなければ、端末は対応前の本体として扱う）。HOMEの生成のたびに、内容が変わったときだけ書く。
 */
export const INTAKE_FEATURES_PATH='90_system/intake-features.json';
/**
 * 端末が使える依頼の種類（登録表の順）と、端末が本体の設定に合わせるための値。max_backdate_daysは出来事の日付をさかのぼれる日数、
 * calendar_titlesは端末からカレンダーへ入れる予定の件名に項目の本文を入れるか（projectなら入れない）。calendar_due_datesは入れる期日（firmなら本人が「必ず」を付けた期日だけ）。
 * item_record_scopesは、期日・定例の回・手間の目安・場所・道具の札・資料・連絡待ち・「いつかやる」・手順・取りかかり中・次に話すこと・定例の「そのまま」・頼まれたこと・AIに任せるの依頼（item-schedule・item-occurrence・item-round-keep・item-effort・item-contexts・item-references・item-wait・item-someday・item-steps・item-progress・item-agenda・item-promise・item-delegation）で、プロジェクトの代わりに指定できる置き場（_unassignedはプロジェクト未定の本人が追加した行動）。
 * project_outcomeは、プロジェクトの望む結果（outcome）を、定義の変更（project-definition）・作成（project-create）・案の採用（project-approve）で送れることと、その上限（正規化した後の文字数と行数）。
 * project_not_doingは、プロジェクトのやらないこと（not_doing）を、定義の変更（project-definition）・作成（project-create）・案の採用（project-approve）で送れることと、その上限（件数・1件の文字数。コードポイントで数える）。
 *   exclusion_reasonは、項目を「やらないと決めたこと」として外す依頼（item-resolutionのreason。当たった行をnot_doing_lineに添える）の理由の値。
 * wait_repliesは、連絡待ちの「返事が来たかも」の一覧（pathに書く。候補はmax件まで）を本体が作ることと、「違う」の依頼（item-wait-reply）を受け付けること。
 * action_from_sectionsは、AIの行を「やることに確定」で行動にするとき、項目キー（action_from_key）で指せる元の行の欄（openは未解決の項目。同じメモの同じ文面の提案と未解決は未解決の1行にまとめるため）。
 * action_sectionsは、本人が足す行（kind: action）を載せられる欄。openは、metaのaction_sectionをopenにして、プロジェクトの未解決に本人が追加した問い（決めたいこと）として載せる（プロジェクト未定には載せられない）。
 * project_currentは、本人が自分の言葉で書く現在地（project-current）の上限（行数・1行の文字数）と、書いた後に記録が増えていて書き直しを促す日数。
 * action_movesは、本人が追加した行動を別の置き場へ移せる（移す先へ行動を追加し、元の行動をaction_from_*で指すと、記録を写して元の行動を一覧から外す）こと。
 * project_create_fieldsは、プロジェクトの作成（project-create）に添えられる欄（first_actionは最初の次の一手。action_textと、引き取る元の行のaction_from_*）。
 * action_fieldsは、行動の追加（kind: action）に添えて、行動の記録として一緒に付けられる欄（effortは手間の目安、contextsは場所・道具の札、dueは期日、repeatは定例の繰り返し）と、もう済んでいた「提案」の行を1回で完了にする印（done）。
 * item_stepsは、次の一手の手順の依頼（item-steps）の手順の数の下限・上限と、手順1つの文字数の上限。
 * item_blocksは、先に済ませることの依頼（item-blocks）で1項目に付けられる先の項目の数の上限。
 * item_progressは、取りかかり中の依頼（item-progress）のひとことの文字数の上限と、HOMEで「多い」と添える件数・「止まった」とする更新のない日数。
 * project_status_noteは、プロジェクトの状態の切り替え（project-status）で、休止・完了にするときに本文へ締めのひとことを書けることと、その上限（正規化した後の文字数と行数）。
 * project_resumeは、プロジェクトを休止にするとき（project-status）と休止中の見直し（someday-reviewのkeep）に再開を考える日（resume_on）を付けられることと、決めた日から選べる日数の上限・候補の月数。
 * day_closeは、1日の締めの依頼（day-close）の明日へのひとことの上限（文字数・行数）と、さかのぼって締められる日数。
 * project_areasは、プロジェクトの領域の依頼（project-area、project-createのarea）の領域の文字数の上限と、アプリの好み（client-preferences）でそろえる領域の語彙（areas）の上限。
 * item_contextsは、場所・道具の札の依頼（item-contexts）の上限（1項目の札の数・札の文字数）と、アプリの好み（client-preferences）でそろえる札の語彙（contexts）の上限。
 * item_referencesは、次の一手・未解決に資料を添える依頼（item-references）で1項目に添えられる資料の数・名前の文字数・URLの文字数の上限。
 * referencesは、資料の依頼（reference-mark、captureのreference・reference_title）の資料の名前の文字数の上限。memo_onlyはモデルを呼ばないメモの資料保存、text_max_charsは本文の上限。
 * idea_closeは、アイデアを「いつかやる」に置かずにしまえ（someday-reviewのstart・drop）、しまったアイデアを戻せる（reopen）こと。しまったアイデアは「いつかやる」の一覧（someday.json）のclosed_ideasに載る。
 * attachmentsは、メモに添えるファイル（captureのattachment。ファイルはInput/files/<request_id>に置く）の大きさの上限（バイト）とファイル名の上限（UTF-8のバイト数）。
 * intake_archiveは、本体が受け付けてからafter_days日を過ぎた依頼のファイルと受領記録を、自動でまとめて消すこと（設定のintake.archiveAfterDaysを書いたときだけ載る。端末の「保存と反映」からその依頼が消える）。
 * worked_itemsは、作業要約（kind: work-summary、projectあり）に添えられる進めた次の一手（worked_items）の数の上限・引用の文字数の上限・状態（進めた・終えたかも）。
 * capture_fieldsのabout_itemは、メモ（kind: memo）に、本人が選んだ次の一手・未解決の項目キーを添えられること（項目についてのメモ。continuesとは一緒に使えない）。
 * due_loadは、期日が重なる日の数え方（今日から数える日数、1日の件数と手間の合計（時間）の目安、手間の目安を時間に直した値）。firm_crowdedは、件数・手間を問わず重なる日とする「必ず」の期日の件数。端末は本体と同じ規則で数える（毎日・平日の定例は数えない）。
 * project_milestonesは、プロジェクトの節目の依頼（project-milestones）の節目の数・名前の文字数・越えたときのひとことの文字数の上限。振り分け（item-milestone）はプロジェクトの項目だけ。
 * record_revisitsは、記録の「また読む日」の依頼（record-revisit）のひとことの文字数の上限と、HOMEに並べる件数・読み返し待ちとする日数（端末も同じ数で示す）。
 * item_promisesは、頼まれたことの依頼（item-promise）の相手の名前の文字数の上限と、週次レビューに「期日のない頼まれたこと」として出す日数・人の画面に「返した」として残す日数。
 * record_excerptsは、抜き書きの依頼（record-excerpt）の抜き書き・ひとことの文字数の上限と、抜き書きに要る字・数字の数（本文にそのまま含まれる文だけを受け付ける）。
 * project_metricsは、プロジェクトの数字の依頼（project-metrics・metric-value）の数・名前・単位・ひとことの文字数と値の上限、先週からの変化を比べる日数・見込みに使う日数・週次レビューに出す日数（端末も同じ規則で計算する）。
 * project_concernsは、プロジェクトの懸念の依頼（project-concerns）の数・起きたら困ること・兆し・備えの文字数の上限と、重さ「大」の懸念を週次レビューに出す見直していない日数。
 * goalsは、期間のある目標の依頼（goals）の数・名前・達成の目安・ひとことの文字数、1つの目標に結べるプロジェクトの数、期間の上限の日数と、結んだプロジェクトがどれも動いていない目標を週次レビューに出す日数（端末も同じ規則で数える）。
 * looking_backは、HOMEの「前の今ごろ」の何か月前の日を出すか（monthsの順）と1日に出す記録の数（端末も同じ規則で選ぶ）。
 * item_optionsは、選択肢の依頼（item-options）の数の下限・上限と名前・良い点と気になる点・決めた理由（item-resolutionのdecision_reason）の文字数の上限と、週次レビューに「決めかねている問い」として出す日数。並べられるのはプロジェクトの未解決だけ。
 * item_decidedは、選択肢を使わずに、決めたこと（item-resolutionのdecided）と理由（decision_reason）を書いて未解決を解決にできることと、その文字数の上限。書けるのはプロジェクトの未解決だけ。
 * item_decision_checksは、未解決を解決にするとき（item-resolutionのcheck_on）に答え合わせの日を付けられることと、答え合わせの依頼（item-decision-check）の答え・ひとことの文字数の上限、
 *   答え合わせの日の既定の候補（解決した日からの月数）・付けられる今日からの日数の上限、HOMEに並べる件数と、選択肢を並べた未解決の詳細に添える前の答え合わせの件数。
 * item_decisionsは、決めたことの一覧（派生物のパス）と、一覧へ入れる・外す、似た未解決への返事の依頼（item-decision-mark）の操作、プロジェクトごとに載せる件数の上限、作業前の資料に載せる直近の件数。
 * period_reviewは、月と年のふりかえり（月ごとのまとめを書くフォルダー）と、ひとことの依頼（period-note）の文字数・行数の上限、先に並べる取りかかり中の日数、入口を出す日（月替わりから何日か・年末年始の期間）。
 * candidate_declinesは、AIの候補（項目一覧のproposals・itemsの行）を「やらない」と断る・断った候補（項目一覧のdeclined）を戻す依頼（candidate-decline）で、1回に指せる候補の数の上限。
 * answer_undoは、反映されたあとの答えを取り消す依頼（answer-undo）で取り消せる答えの種類。
 * today_picksは、「今日やること」をアプリの好み（client-preferencesのtoday_all）として端末の間でそろえられることと、依頼本文の容量・項目ごとの控えの文字数の上限。
 * day_startは、いまの1日の区切りの時刻（hour。この時刻までは前の日の続き。端末も同じ区切りで「今日」を数える）と、アプリの好み（client-preferencesのday）で選べる時刻の上限（0〜max_hour時）。
 * project_current_draftは、メモから現在地の下書き（項目一覧のcurrent_draft。AIのまとめ・未確認）を作るか（enabled）と、作る間隔の日数。下書きがあるときは、書いた現在地がなくても、空の本文のproject-currentで下げられる。
 * item_titlesは、AIが拾った長い行に付く一覧用の短い見出し（now-itemsのitems・proposalsのtitle）の文字数の上限。
 * screen_stateは、アプリの「今日」と「確認」に並べるものを本体が計算したファイル（派生物のパス）と、並べてある日数（今日から）。
 * item_relatedは、メモが触れている項目のAIの推定（now-itemsの項目のrelated。メモのIDと引用）を載せることと、1項目に載せる数の上限。違うものはitem-hint-dismissで見送れる。
 * organize_auto_retryは、整理（AIの読み取り）に1回失敗したメモを、自動で1回だけやり直すか（enabled）と、それまでの時間（after_hours）。「読まなくてよい」の印の依頼（organize-skip）は、操作の一覧（operations）で知る。
 * memo_splitは、メモを話ごとに分ける依頼（memo-split）の記録のフォルダー・「混ざっているかも」の一覧（派生物）のパスと、1つのメモから分けられる数の上限。
 * item_delegationsは、AIに任せるの依頼（item-delegation）の相手・ひとことの文字数の上限と、週次レビューに「動きのない任せた項目」として出す日数。
 * item_questionsは、任されたAIからの質問（item-question）と本人の答え（item-answer）の文字数・候補の数・行数の上限。AI（MCP）は、これがあるときだけ質問を残す。
 * item_schedule_fieldsは期日の依頼に添えられる欄（repeatは定例。weekdaysは、繰り返しに曜日を指定できること。行動の追加に添える繰り返しでも同じ。firmnessは期日の重み（必ず・目安）。行動の追加でも同じ）。item_effortsは手間の目安の依頼（item-effort）で選べる値。askは「記録に聞く」を本人が設定で有効にしているかと、問いの上限の文字数。researchは「調べてまとめる」が有効か、依頼の上限の文字数と、エージェントに許す道具、from_memosは最初に「調べて:」などの印を付けたメモも依頼にするか（capture_fieldsのresearchで、メモごとに選べる）、app_memosはアプリ（作業ツールの名前がcontext-hub-client）で書いたメモも印で依頼にするか（これがない本体は、アプリのメモをAIのメモとして見分けない）。
 */
export function intakeFeatures(config:Pick<HubConfig,'capture'|'organize'|'calendar'|'ask'|'intake'|'dueLoad'|'research'|'dayStartHour'|'currentDraft'>){return{schema_version:1 as const,operations:[...intakeOperationNames],work:{version:1 as const,comparison:true,current:'90_system/work/current.json',actions:workActions},capture_fields:['happened_on','continues','reference','reference_title','reference_only','attachment','worked_items','about_item','research'],worked_items:{max:WORKED_ITEMS_MAX,quote_max_chars:WORKED_QUOTE_CHARS,states:[...workedStates]},capture_kinds:['memo','work-summary','action'],action_scopes:[UNASSIGNED_SCOPE],action_from_sections:['next','open'],action_sections:[...actionSections],action_moves:true,project_create_fields:['first_action'],project_outcome:{max_chars:PROJECT_OUTCOME_CHARS,max_lines:PROJECT_OUTCOME_LINES},project_not_doing:{max_items:PROJECT_NOT_DOING_MAX,max_chars:PROJECT_NOT_DOING_CHARS,exclusion_reason:'out-of-scope' as const},wait_replies:{max:WAIT_REPLIES_MAX,path:waitRepliesPath},item_scopes:[UNASSIGNED_SCOPE],item_record_scopes:[UNASSIGNED_SCOPE],review_rejects:['stale'],item_schedule_fields:['repeat','weekdays','firmness'],item_efforts:[...itemEfforts],action_fields:['effort','contexts','due','repeat','firmness','done'],item_contexts:{max_tags:CONTEXT_TAGS_MAX,max_chars:CONTEXT_TAG_CHARS,vocabulary_max:CONTEXT_VOCABULARY_MAX},project_areas:{max_chars:AREA_CHARS,vocabulary_max:AREA_VOCABULARY_MAX},item_steps:{min:ITEM_STEPS_MIN,max:ITEM_STEPS_MAX,max_chars:ACTION_TEXT_CHARS},item_blocks:{max:ITEM_BLOCKS_MAX},item_progress:{note_max_chars:PROGRESS_NOTE_CHARS,limit:PROGRESS_LIMIT,stale_days:PROGRESS_STALE_DAYS},day_close:{max_chars:DAY_NOTE_CHARS,max_lines:DAY_NOTE_LINES,back_days:DAY_CLOSE_BACK_DAYS},project_current:{max_lines:PROJECT_CURRENT_LINES,line_max_chars:PROJECT_CURRENT_LINE_CHARS,stale_days:PROJECT_CURRENT_STALE_DAYS},project_current_draft:{enabled:currentDraftSettings(config).enabled,interval_days:currentDraftSettings(config).intervalDays},project_status_note:{max_chars:STATUS_NOTE_CHARS,max_lines:STATUS_NOTE_LINES},project_resume:{max_days:PROJECT_RESUME_MAX_DAYS,months:[...PROJECT_RESUME_MONTHS]},someday_review_days:SOMEDAY_REVIEW_DAYS,idea_close:true,references:{title_max_chars:REFERENCE_TITLE_CHARS,memo_only:true,text_max_chars:config.capture.maxInputChars},item_references:{max:ITEM_REFERENCES_MAX,title_max_chars:REFERENCE_TITLE_CHARS,url_max_chars:ITEM_REFERENCE_URL_CHARS},attachments:{max_bytes:maxFileBytes(config),name_max_bytes:FILE_NAME_BYTES},item_titles:{max_chars:ITEM_TITLE_CHARS},item_related:{max_per_item:ITEM_RELATIONS_LISTED},screen_state:{path:screenStatePath,days:SCREEN_STATE_DAYS},organize_auto_retry:{enabled:config.organize.maxAttempts>1,after_hours:ORGANIZE_AUTO_RETRY_HOURS},ask:{enabled:config.ask.enabled,max_question_chars:ASK_QUESTION_CHARS},max_backdate_days:config.capture.maxBackdateDays??DEFAULT_MAX_BACKDATE_DAYS,calendar_titles:config.calendar?.titles??'item',calendar_due_dates:config.calendar?.dueDates??'all',due_load:(({days,maxItems,maxHours})=>({days,max_items:maxItems,max_hours:maxHours,effort_hours:{...EFFORT_HOURS},firm_crowded:FIRM_CROWDED}))(dueLoadSettings(config)),project_milestones:{max:MILESTONES_MAX,title_max_chars:MILESTONE_TITLE_CHARS,note_max_chars:MILESTONE_NOTE_CHARS},record_revisits:{note_max_chars:REVISIT_NOTE_CHARS,home_limit:REVISIT_HOME_LIMIT,overdue_days:REVISIT_OVERDUE_DAYS},item_promises:{who_max_chars:WAIT_WHO_CHARS,undated_days:PROMISE_UNDATED_DAYS,returned_days:PROMISE_RETURNED_DAYS},item_delegations:{to_max_chars:DELEGATION_TO_CHARS,note_max_chars:DELEGATION_NOTE_CHARS,stale_days:DELEGATION_STALE_DAYS},item_questions:{text_max_chars:QUESTION_TEXT_CHARS,choices_max:QUESTION_CHOICES_MAX,choice_max_chars:QUESTION_CHOICE_CHARS,answer_max_chars:QUESTION_ANSWER_CHARS,answer_max_lines:QUESTION_ANSWER_LINES},item_options:{min:ITEM_OPTIONS_MIN,max:ITEM_OPTIONS_MAX,label_max_chars:OPTION_LABEL_CHARS,note_max_chars:OPTION_NOTE_CHARS,reason_max_chars:DECISION_REASON_CHARS,undecided_days:OPTIONS_UNDECIDED_DAYS},item_decided:{max_chars:DECIDED_CHARS,reason_max_chars:DECISION_REASON_CHARS},item_decision_checks:{outcomes:[...decisionCheckOutcomes],note_max_chars:DECISION_CHECK_NOTE_CHARS,preset_months:[...DECISION_CHECK_PRESET_MONTHS],max_days:DECISION_CHECK_MAX_DAYS,home_limit:DECISION_CHECK_HOME_LIMIT,recent:DECISION_CHECK_RECENT},item_decisions:{path:decisionsPath,actions:[...decisionMarkActions],listed_max:DECISIONS_LISTED_MAX,recent:DECISIONS_RECENT},period_review:{path:periodsDir,note_max_chars:PERIOD_NOTE_CHARS,note_max_lines:PERIOD_NOTE_LINES,long_progress_days:PERIOD_LONG_PROGRESS_DAYS,month_entry_days:PERIOD_MONTH_ENTRY_DAYS,year_entry:{...PERIOD_YEAR_ENTRY}},candidate_declines:{max:CANDIDATE_DECLINES_MAX},answer_undo:{kinds:[...answerUndoKinds]},today_picks:{group:'today_all' as const,max_bytes:PREFERENCES_MAX_BYTES,text_max_chars:TODAY_TEXT_CHARS},day_start:{hour:config.dayStartHour,max_hour:DAY_START_MAX},memo_split:{path:memoSplitDir,mixed_path:mixedMemosPath,parts_max:MEMO_SPLIT_PARTS_MAX},record_excerpts:{quote_max_chars:EXCERPT_QUOTE_CHARS,note_max_chars:EXCERPT_NOTE_CHARS,min_letters:EXCERPT_MIN_LETTERS},project_metrics:{max:METRICS_MAX,name_max_chars:METRIC_NAME_CHARS,unit_max_chars:METRIC_UNIT_CHARS,note_max_chars:METRIC_NOTE_CHARS,value_max:METRIC_VALUE_MAX,change_days:METRIC_CHANGE_DAYS,trend_days:METRIC_TREND_DAYS,stale_days:METRIC_STALE_DAYS},project_concerns:{max:CONCERNS_MAX,text_max_chars:CONCERN_TEXT_CHARS,sign_max_chars:CONCERN_SIGN_CHARS,prep_max_chars:CONCERN_PREP_CHARS,quiet_days:CONCERN_QUIET_DAYS},goals:{max:GOALS_MAX,title_max_chars:GOAL_TITLE_CHARS,done_when_max_chars:GOAL_DONE_WHEN_CHARS,note_max_chars:GOAL_NOTE_CHARS,projects_max:GOAL_PROJECTS_MAX,span_days_max:GOAL_SPAN_DAYS_MAX,quiet_days:GOAL_QUIET_DAYS},looking_back:{months:LOOKING_BACK_OFFSETS.map(o=>o.months),per_day:LOOKING_BACK_PER_DAY},research:{enabled:researchSettings(config).enabled,max_question_chars:RESEARCH_QUESTION_CHARS,tools:[...researchSettings(config).tools],from_memos:researchSettings(config).enabled&&researchSettings(config).fromMemos!==false,app_memos:researchSettings(config).enabled&&researchSettings(config).fromMemos!==false},...(config.intake?.archiveAfterDays?{intake_archive:{after_days:config.intake.archiveAfterDays}}:{})};}
export async function writeIntakeFeaturesLocked(config:Pick<HubConfig,'capture'|'organize'|'calendar'|'ask'|'intake'|'dueLoad'|'research'|'dayStartHour'|'currentDraft'>,vault:Vault):Promise<void>{const raw=JSON.stringify(intakeFeatures(config),null,2)+'\n';if(await vault.read(INTAKE_FEATURES_PATH)!==raw)await vault.write(INTAKE_FEATURES_PATH,raw);}
