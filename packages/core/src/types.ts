export interface HubConfig {
  schema_version: 1;
  vaultPath: string;
  statePath: string;
  timezone: string;
  /** 1日の区切りの時刻（0〜6時。既定4）。この時刻までは前の日の続きとして扱う。アプリの設定（client-preferencesのday）があれば、読み込みのときにその値で置き換える（day-start.ts）。 */
  dayStartHour: number;
  policy: { projectRoots: {path:string;projectId:string}[]; /** 採用した方針（判断・好み）を、採用か前回「まだ有効」と確かめてからこの日数でHOMEの見直しに出す。0で出さない。既定90。 */ reviewDays?: number };
  capture: { maxInputChars: number; allowedSenderIds: string[]; /** 出来事の日付として受け付ける、記録した日からの日数の上限（既定365）。 */ maxBackdateDays?: number; /** メモに添えられるファイルの大きさの上限（バイト。既定25MiB、最大200MiB）。 */ maxFileBytes?: number };
  organize: {
    maxItemsPerRun: number; maxAttempts: number; timeoutSec: number; projectThreshold: number; /** 非推奨・未使用。旧設定の互換のため受け付ける。 */ lockStaleSec?: number;
    llm: { provider: 'mock' | 'openclaw-infer'; model: string | null; maxOutputChars: number; executable: string; agent?: string; thinking?: ThinkingLevel };
  };
  retrieve: { contextMaxChars: number; discordMaxChars: number; /** 最終根拠からこの日数を超えた進行中プロジェクトをHOMEで停滞と表示する。 */ staleDays: number; /** ふりかえり（REVIEW.md）の集計日数。 */ digestDays: number };
  logging: { dir: string; retentionDays: number };
  /** 作業記録の下書きに使うローカルリポジトリ。本人が設定したものだけを読み取り専用で参照する。 */
  git: { enabled: boolean; repos: { projectId: string; path: string; name?: string }[]; maxCommits: number; lookbackDays: number };
  /** バックアップから復元できるかの確認。dirは scripts/vault-backup.sh の保存先（Vaultの外）。確かめた復元点がverifyMaxAgeDaysより古いとHOMEで知らせる。 */
  backup?: { dir: string | null; verifyMaxAgeDays: number;
    /** 暗号化したバックアップ（.tar.gz.age）を確かめるときのageの秘密鍵のファイル（Vaultの外）。未設定なら暗号化したバックアップは確かめられない。 */ ageIdentity?: string | null;
    /** ageのコマンド。launchdなどPATHが短い環境では絶対パスにする。 */ ageCommand?: string };
  /**
   * 受け付けた古い依頼のまとめ。archiveAfterDaysを書くと、cycleが受付の後に、受け付けてからその日数（30〜3650）を過ぎた依頼のファイルと受領記録を
   * 90_system/intake-archive/の月ごとの1ファイルへまとめて消す（確かめた復元点が新しいときだけ）。nullなら自動ではまとめない（ctx intake archiveで手動）。
   */
  intake?: { archiveAfterDays: number | null };
  /** 似た行のまとめで、言い換えをAIに判定させる設定（item-dedupe.ts）。省略時は既定値（有効）。 */
  dedupe?: { enabled: boolean; timeoutSec: number; maxRows: number };
  /** 現在地の下書きをAIに作らせる設定（current-drafts.ts）。省略時は既定値（有効・7日に1回まで）。 */
  currentDraft?: { enabled: boolean; intervalDays: number; timeoutSec: number };
  /**
   * 週次の統合。たまったメモをモデルがまとめて読み、メモ1件を読むだけでは分からないこと（つながり・考えの変化・止まっている意図・次の一手・問い）を返す。
   * 既定では無効。有効にすると、cycleがintervalDaysごとに1回だけ実行する。モデルの接続先はorganize.llmを使い、思考の深さ（thinking）は整理と別に決める。
   * 1回の呼び出しに渡すメモは、全文で渡す件数（maxFocusMemos）と1行にして渡す件数（maxContextMemos）で区切る。
   * timeoutSecは、形式の作り直しと分けた呼び出しを含む、1回の実行全体の時間の上限。
   * maxCallsを2以上にしたときだけ、全文で渡すメモを複数回の呼び出しに分ける。
   */
  synthesis: { enabled: boolean; intervalDays: number; thinking: ThinkingLevel; timeoutSec: number; maxFocusMemos: number; maxContextMemos: number; maxCalls: number };
  /**
   * 記録に聞く（ctx ask・アプリの「記録に聞く」）。問いに近い記録を最大maxSources件選び、整理と同じモデルに記録だけを根拠に答えさせる。
   * 答えの各文には根拠の記録の引用を付けさせ、引用が記録にそのまま含まれない文はコードが落とす。
   * アプリからの問いはcycleで1回にmaxPerCycle件まで答え、直近24時間の呼び出しがdailyLimitに達したら次の日まで待たせる。
   */
  ask: { enabled: boolean; maxSources: number; timeoutSec: number; maxPerCycle: number; dailyLimit: number };
  /**
   * 調べてまとめる（ctx research・アプリの「調べてまとめる」）。OpenClawの`agent exec`でエージェントを1回動かし、Webを調べて資料の下書きを書かせる。
   * 既定では無効。toolsは許す道具（web_search・web_fetch・browser。既定は前の2つ）で、それ以外の道具は禁じる。エージェントには本人の記録を渡さず、
   * 調べた後に道具を持たないモデル（記録に聞くと同じ呼び出し）で、依頼に近い記録を最大maxRecords件、伏せ字にして突き合わせる。
   * アプリからの依頼はcycleで1回にmaxPerCycle件まで調べ、直近24時間の呼び出しがdailyLimitに達したら次の日まで待たせる。modelとthinkingは省略時OpenClawの設定に従う。
   * fromMemos（省略時は有効）は、最初に「調べて:」などの印を付けたメモも依頼にするか（research-memo.ts）。
   */
  research?: { enabled: boolean; tools: ('web_search' | 'web_fetch' | 'browser')[]; maxRecords: number; timeoutSec: number; maxPerCycle: number; dailyLimit: number; model?: string; thinking?: ThinkingLevel; fromMemos?: boolean };
  /**
   * 本人が付けた期日（と、選んだときは次に見直す日）を、カレンダーに読み込めるファイル（90_system/calendar/contexthub.ics）へ書き出す。既定では無効。
   * titlesがprojectなら、件名と説明に項目の本文を入れず、プロジェクト名と「次の一手」「未解決」だけにする。
   * dueDatesがfirmなら、期日は本人が「必ず」を付けたものだけを書き出す（目安・重みのない期日を予定表に並べない）。省くとall。
   */
  calendar?: { enabled: boolean; reviewDates: boolean; titles: 'item' | 'project'; dueDates?: 'all' | 'firm' };
  /**
   * 期日が重なる日（HOME・今日の見通し・ctx item load・アプリ）。今日からdays日の日ごとに期日の件数と手間の目安の合計を数え、
   * 1日maxItems件を超えるか、手間の合計がmaxHours時間を超える日を示す。省いた値は既定（14日・5件・4時間）。
   */
  dueLoad?: { days: number; maxItems: number; maxHours: number };
  /**
   * MCPサーバー（Codex・Claude Code向け）の設定。includePersonalNotesを有効にすると、今日の見通し・項目の詳細・日付から振り返る
   * （contexthub_today・contexthub_item・contexthub_day）が、取りかかり中のひとこと・連絡待ちの相手・話す相手・明日へのひとことも返す。
   * どれもHOMEとアプリにだけ示す本人のメモなので、既定では無効。
   */
  mcp?: { includePersonalNotes: boolean };
  /** 秘密情報らしい文字列（APIキー・トークン・パスワード等）を、モデルへ渡す前と別AI向けのcontextで伏せる。原文は変えない。 */
  privacy?: { redactSecrets: boolean; /** 追加の検出規則。labelは伏せ字に出す種類名、patternはJavaScriptの正規表現。 */ patterns: { label: string; pattern: string }[] };
}

export interface CaptureRequest {
  source: string; sourceEventId?: string; text: string; occurredAt: string; receivedAt?: string;
  kind?: 'memo' | 'work-summary' | 'action'; project?: string; tool?: string; meta?: Record<string, string>;
  /** 本人が後から記録した出来事の日付（YYYY-MM-DD）。occurredAtは実際に書いた日時のまま渡す。 */
  happenedOn?: string;
  /** 続きとして書いたときの前のメモの入力ID。projectを省くと、前のメモで本人が指定したプロジェクトを引き継ぐ。 */
  continues?: string;
  /** 行動（kind: action）を追加するときに一緒に付ける手間の目安と場所・道具の札。行動の記録（item-efforts・item-contexts）として書く。 */
  effort?: 'quick' | 'hour' | 'half-day'; contexts?: string[];
  /** 行動（kind: action）を追加するときに一緒に付ける期日（YYYY-MM-DD）と定例の繰り返し（期日が要る）。行動の日付の記録（item-schedules）として書く。 */
  due?: string; repeat?: { unit: 'day' | 'week' | 'month'; every: number; weekdays?: number[] | undefined } | null; firmness?: 'firm' | 'soft' | null;
  /** AIが挙げた「提案」の行（項目キーのない候補）が、もう済んでいた。行動として引き取り、同時に完了として記録する。元の行への参照（meta）が要る。 */
  done?: boolean;
  /** メモ・作業要約を資料として保存する（AIの分類に関係なく資料棚に載せる）。referenceTitleは本人が付ける資料の名前。資料の記録（reference-marks）として書く。 */
  reference?: boolean; referenceTitle?: string;
  /**
   * メモに添えるファイル（referenceと一緒に使う）。fileは複製する元のファイルの絶対パス、nameはVaultに置く名前。
   * bytesとsha256は端末が送った値で、あれば複製した内容と比べ、違えば断る。
   */
  attachment?: { file: string; name: string; bytes?: number; sha256?: string };
  /** 作業要約に添える、作業したAIが進めた次の一手（worked-items.ts）。プロジェクトを指定した作業要約にだけ付けられる。 */
  workedItems?: { key: string; state: 'progressed' | 'maybe-done'; quote?: string }[];
  /**
   * 項目についてのメモとして書くときの、次の一手・未解決の項目キー（about-item.ts）。置き場はproject（省くとプロジェクト未定）で決める。
   * メモにだけ付けられる。項目が見当たらないときは、結び付けのないふつうのメモとして保存する（本文を失わない）。
   */
  aboutItem?: string;
  /**
   * メモを調べものの依頼にもするか（research-memo.ts）。trueは印がなくても依頼にし、falseは依頼にしない。省くとメモの最初の印（「調べて:」など）で見分ける。
   * 本体で調べてまとめるが無効なら、どれでもメモを保存するだけ。
   */
  research?: boolean;
}
export interface CaptureResult { inputId: string; deduped: boolean; path: string; receivedAt: string }
export interface Input {
  /** 本文の由来。以前の原文は書き換えず、読むときに入力経路などから確かめる。 */
  authorship?: import('./authorship.js').Authorship;
  schema_version: 1; id: string; /** actionは本人が直接追加した次の一手（モデルで整理しない）。 */ kind: 'memo' | 'work-summary' | 'action' | 'correction'; source: string; source_event_id: string; corrects_input_id?: string;
  occurred_at: string; received_at: string; project?: string; tool?: string;
  meta?: Record<string, string>; origin: 'user-note' | 'ai-self-report'; text: string; path: string;
  /** 新規保存時に資料と指定したメモ。資料棚の表示とは別に、自動読み取りを止める。 */
  reference_only?: true;
  /** 本人が指定した出来事の日付。あるときoccurred_atはその日の正午で、recorded_atが実際に書いた日時。 */
  happened_on?: string; recorded_at?: string;
  /** 本人が「続き」として書いたときの前のメモ（訂正を除いた元の入力）のID。 */
  continues_input_id?: string;
  /** 資料の保存時に見つからなかった前のメモの指定。再送の照合だけに使う。 */
  unresolved_continues_id?: string;
  /** メモに添えたファイル（Vault内の場所・名前・大きさ・SHA-256）。 */
  attachment?: { path: string; name: string; bytes: number; sha256: string };
  /** 作業したAIが作業要約に添えた、進めた次の一手（項目キー・進めた／終えたかも・根拠の引用）。 */
  worked_items?: { key: string; state: 'progressed' | 'maybe-done'; quote?: string | undefined }[];
  /** 本人がこのメモを書くときに選んだ、次の一手・未解決の項目（置き場・キー・欄・根拠の入力・本文）。 */
  about_item?: { project_id: string; item_key: string; section: 'next' | 'open'; input_id: string; text: string };
  /** 1つのメモを話ごとに分けてできたメモの、元のメモ・分けたときの本文の入力・本文の中の範囲（memo-splits.ts）。 */
  split_from?: { input_id: string; text_input_id: string; start: number; end: number };
}
export interface Project {
  id: string; title: string; aliases: string[]; keywords: string[]; status: string;
  /** 本人がこのプロジェクトを統合した先のID。入力・完了報告・日付は統合先のものとして読み替える（原文と記録は書き換えない）。 */
  merged_into?: string;
  /** 本人が付けた領域（責任範囲。例: 仕事・家）。AIへは渡さず、登録簿のハッシュにも含めない。 */
  area?: string;
  /** 本人が書いた望む結果（何をもって完了か）。書いていなければ無い。AIの整理と再関連付けにも渡す。 */
  outcome?: string;
  /** 本人が書いたやらないこと（範囲の外。1行1件）。書いていなければ無い。整理のAIへ引用データとして渡すが、登録簿のハッシュには含めない。 */
  not_doing?: string[];
}
export interface ExtractedItem { text: string; status: 'confirmed' | 'proposal' | 'unverified'; input_id?: string }
/** 整理の根拠。位置は改行をLFにそろえた版のUnicodeコードポイントで終端を含まない。 */
export interface ExtractionSegment {
  part: number;
  quote: string;
  role: 'observation' | 'task_candidate' | 'question_candidate';
  title?: string;
  project_candidates?: string[];
  source_ref: { input_id: string; revision: string; start: number; end: number };
}
export interface OrganizeResult {
  /** 根拠を位置付きで読んだ結果。旧形式では省略。 */
  segments?: ExtractionSegment[];
  project_proposal?: ProjectProposal | null;
  category: 'idea' | 'task' | 'reference' | 'question' | 'project-update' | 'decision-candidate' | 'unclassified';
  summary: string;
  project_candidates: { id: string; confidence: number }[];
  next_action_suggestions: string[];
  extracted: { current: ExtractedItem[]; next: ExtractedItem[]; open: ExtractedItem[] };
  knowledge_candidate: { kind: 'knowledge' | 'decision' | 'preference'; claim: string; rationale: string } | null;
  new_project_hint: string | null;
  /** 本人が指定したプロジェクトの既存の次の一手・未解決のうち、このメモで片付いた可能性があるもの（AI推定・未確認）。 */
  resolution_hints?: ResolutionHint[];
}
/** 片付いたかもしれない項目のキーと、根拠としてメモから引用した原文。完了・解決の確定ではない。 */
export interface ResolutionHint { item_key: string; quote: string }
export interface ProjectProposal { title:string; aliases:string[]; keywords:string[]; rationale:string }
export interface Receipt {
  root_input_id?: string; evidence_ids?: string[]; evidence_hash?: string; project_registry_hash?: string;
  schema_version: 1; input_id: string; input_hash?: string; status: 'organized' | 'failed'; attempts: number; organized_at: string;
  llm: { provider: string; model: string; prompt_version: number };
  result: OrganizeResult | null; writes: string[]; error: string | null;
}
export type ThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high';
export interface LlmOptions { timeoutSec: number; maxOutputChars: number; model: string | null }
/** model は実行側が報告した provider/model。報告がなければ省略する。 */
export interface LlmCompletion { text: string; model?: string }
export interface LlmClient { complete(prompt: string, opts: LlmOptions): Promise<LlmCompletion> }
