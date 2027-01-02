import {projectIdSchema} from './projects.js';
import { DEFAULT_CURRENT_DRAFT } from './current-draft-settings.js';
import { DEFAULT_DEDUPE } from './item-dedupe-settings.js';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { resolve, join, relative, isAbsolute } from 'node:path';
import { z, ZodError } from 'zod';
import { issuePaths } from './error-message.js';
import { dartPatternProblem } from './secrets.js';
import { DAY_START_DEFAULT, DAY_START_MAX } from './day-rule.js';
import { applyDayStart } from './day-start.js';
import type { HubConfig } from './types.js';
import { MAX_FILE_BYTES_LIMIT } from './attachments.js';
import { INTAKE_ARCHIVE_MIN_DAYS } from './intake/archive-days.js';
import { DEFAULT_DUE_LOAD, DUE_LOAD_DAYS_MAX } from './item-load.js';
import { defaultResearch, researchToolsSchema } from './research-agent.js';

export function expandPath(value: string): string {
  return resolve(value === '~' ? homedir() : value.startsWith('~/') ? join(homedir(), value.slice(2)) : value);
}
/** 週次の統合の既定値。既定では無効で、有効にしても呼び出しは間隔ごとに1回。 */
const defaultSynthesis = (): HubConfig['synthesis'] => ({ enabled: false, intervalDays: 7, thinking: 'medium', timeoutSec: 150, maxFocusMemos: 30, maxContextMemos: 100, maxCalls: 1 });
/** 記録に聞くの既定値。本人が問いを送ったときだけモデルを呼び、1日の上限で呼び出しを抑える。 */
export const defaultAsk = (): HubConfig['ask'] => ({ enabled: true, maxSources: 20, timeoutSec: 90, maxPerCycle: 3, dailyLimit: 30 });
export function defaultConfig(vaultPath: string, statePath = join(homedir(), 'Library/Application Support/context-hub')): HubConfig {
  return {
    schema_version: 1, vaultPath: expandPath(vaultPath), statePath: expandPath(statePath), timezone: 'Asia/Tokyo', dayStartHour: DAY_START_DEFAULT,
    policy: {projectRoots:[]},
    capture: { maxInputChars: 8000 },
    organize: { maxItemsPerRun: 20, maxAttempts: 3, timeoutSec: 60, projectThreshold: 0.7,
      llm: { provider: 'mock', model: null, maxOutputChars: 12_000, executable: 'openclaw' } },
    retrieve: { contextMaxChars: 6000, staleDays: 14, digestDays: 7 },
    logging: { dir: join(expandPath(statePath), 'logs'), retentionDays: 14 },
    git: { enabled: false, repos: [], maxCommits: 30, lookbackDays: 14 },
    synthesis: defaultSynthesis(),
    ask: defaultAsk(),
    research: defaultResearch(),
    privacy: { redactSecrets: true, patterns: [] },
    backup: { dir: null, verifyMaxAgeDays: 7, ageIdentity: null, ageCommand: 'age' },
    intake: { archiveAfterDays: null },
  };
}
const positive = z.number().int().min(1).max(1_000_000);
const configSchema = z.object({
  schema_version: z.literal(1), vaultPath: z.string().min(1), statePath: z.string().min(1), timezone: z.literal('Asia/Tokyo'),
  // 1日の区切りの時刻。アプリの設定で決めた値があれば、そちらを使う（day-start.ts）。
  dayStartHour: z.number().int().min(0).max(DAY_START_MAX).default(DAY_START_DEFAULT),
  policy: z.object({projectRoots:z.array(z.object({path:z.string().refine(isAbsolute,'絶対パスが必要です'),projectId:projectIdSchema}).strict()).max(1000),reviewDays:z.number().int().min(0).max(3650).optional()}).strict(),
  capture: z.object({ maxInputChars: positive.max(100_000), maxBackdateDays: positive.max(3650).optional(), maxFileBytes: z.number().int().min(1).max(MAX_FILE_BYTES_LIMIT).optional(),
    // 旧版（Discord連携があった版）の設定を読めるよう受け付けるが使わない。
    allowedSenderIds: z.array(z.string()).optional() }).strict(),
  organize: z.object({ maxItemsPerRun: positive.max(1000), maxAttempts: positive.max(10), timeoutSec: positive.max(600), projectThreshold: z.number().min(0).max(1),
    // 旧版の設定を読めるよう受け付けるが使わない。ロックは自動回収せず、ctx doctor --unlock で明示的に回収する。
    lockStaleSec: positive.optional(),
    llm: z.object({ provider: z.enum(['mock', 'openclaw-infer']), model: z.string().min(1).nullable(), maxOutputChars: positive.max(100_000), executable: z.string().min(1), agent: z.string().regex(/^[a-z0-9_-]+$/).optional(), thinking: z.enum(['off', 'minimal', 'low', 'medium', 'high']).optional() }).strict() }).strict(),
  retrieve: z.object({ contextMaxChars: positive.min(200), staleDays: positive.max(3650).default(14), digestDays: positive.max(366).default(7),
    // 旧版（Discord連携があった版）の設定を読めるよう受け付けるが使わない。
    discordMaxChars: positive.min(100).max(2000).optional() }).strict(),
  logging: z.object({ dir: z.string().min(1), retentionDays: positive.max(3650) }).strict(),
  // 既定では無効。本人が明示したローカルリポジトリだけを読み取り専用で参照する。
  git: z.object({ enabled: z.boolean(), repos: z.array(z.object({ projectId: projectIdSchema, path: z.string().refine(v => isAbsolute(v) || v === '~' || v.startsWith('~/'), '絶対パスが必要です'), name: z.string().min(1).max(100).regex(/^[^\r\n]+$/).optional() }).strict()).max(100),
    maxCommits: positive.max(200), lookbackDays: positive.max(366) }).strict().refine(g => new Set(g.repos.map(r => expandPath(r.path))).size === g.repos.length, '同じリポジトリを重ねて設定できません').default({ enabled: false, repos: [], maxCommits: 30, lookbackDays: 14 }),
  // 既定では無効。有効にしたときだけ、cycleが間隔ごとに1回、たまったメモをまとめてモデルへ渡す。
  synthesis: z.object({ enabled: z.boolean(), intervalDays: positive.max(90), thinking: z.enum(['off', 'minimal', 'low', 'medium', 'high']), timeoutSec: positive.max(600),
    maxFocusMemos: positive.max(100), maxContextMemos: z.number().int().min(0).max(500), maxCalls: positive.max(4) }).strict().default(defaultSynthesis()),
  // 既定で有効。本人が問いを送ったときだけモデルを呼ぶ。
  ask: z.object({ enabled: z.boolean(), maxSources: positive.max(50), timeoutSec: positive.max(600), maxPerCycle: positive.max(20), dailyLimit: positive.max(1000) }).strict().default(defaultAsk()),
  // 既定で有効。cycleで新しい行があるときだけ、似た行の組をモデルに判定させる（item-dedupe.ts）。
  dedupe: z.object({ enabled: z.boolean(), timeoutSec: positive.max(600), maxRows: positive.min(2).max(500) }).strict().optional(),
  // 既定で有効。メモの増えたプロジェクトがあるときだけ、intervalDaysに1回、現在地の下書きをモデルに作らせる（current-drafts.ts）。週に1回より多くは呼ばない。
  currentDraft: z.object({ enabled: z.boolean(), intervalDays: positive.min(7).max(90), timeoutSec: positive.max(600) }).strict().optional(),
  // 既定では無効。有効にしたときだけ、アプリや ctx research の依頼でエージェントにWebを調べさせる。許す道具は検索と取得が既定で、ブラウザは書いたときだけ。
  research: z.object({ enabled: z.boolean(), tools: researchToolsSchema, maxRecords: z.number().int().min(0).max(20), timeoutSec: positive.min(60).max(3600), maxPerCycle: positive.max(5), dailyLimit: positive.max(100),
    model: z.string().min(1).max(200).regex(/^[^\s]+$/).optional(), thinking: z.enum(['off', 'minimal', 'low', 'medium', 'high']).optional(),
    // 省略時は有効。falseにすると、最初に「調べて:」などの印を付けたメモを依頼にしない（アプリの画面とctx researchの依頼だけになる）。
    fromMemos: z.boolean().optional() }).strict().default(defaultResearch()),
  // 既定で有効。追加の規則は読み込み時に正規表現として組み立てられることを確かめる。
  privacy: z.object({ redactSecrets: z.boolean(), patterns: z.array(z.object({ label: z.string().min(1).max(40).regex(/^[^\]\r\n]+$/), pattern: z.string().min(1).max(500).refine(v => { try { new RegExp(v, 'gu'); return true; } catch { return false; } }, '正規表現が不正です').superRefine((v, ctx) => { const problem = dartPatternProblem(v); if (problem) ctx.addIssue({ code: 'custom', message: problem }); }) }).strict()).max(50) }).strict().default({ redactSecrets: true, patterns: [] }),
  // 既定では無効。有効にすると、HOMEの生成のたびに期日をカレンダー用のファイルへ書き出す（内容が変わったときだけ）。
  calendar: z.object({ enabled: z.boolean(), reviewDates: z.boolean(), titles: z.enum(['item', 'project']), dueDates: z.enum(['all', 'firm']).optional() }).strict().default({ enabled: false, reviewDates: false, titles: 'item' }),
  // 既定では未設定。バックアップ先を書くと、ctx backup verify が最新のアーカイブを確かめ、HOMEが復元点の古さを知らせる。
  // ageIdentityは暗号化したバックアップ（.tar.gz.age）を確かめるときだけ使うageの秘密鍵のファイル。Vaultと同期フォルダーの外に置く。
  backup: z.object({ dir: z.string().refine(v => isAbsolute(v) || v === '~' || v.startsWith('~/'), '絶対パスが必要です').nullable(), verifyMaxAgeDays: positive.max(3650),
    ageIdentity: z.string().refine(v => isAbsolute(v) || v === '~' || v.startsWith('~/'), '絶対パスが必要です').nullable().default(null), ageCommand: z.string().min(1).max(500).regex(/^[^\r\n\0]+$/).default('age') }).strict().default({ dir: null, verifyMaxAgeDays: 7, ageIdentity: null, ageCommand: 'age' }),
  // 既定では無効。有効にすると、MCPの読取ツール（今日の見通し・項目の詳細・日付から振り返る）が、取りかかり中のひとこと・連絡待ちの相手・
  // 話す相手・明日へのひとことも返す（別のAIへ渡る）。
  mcp: z.object({ includePersonalNotes: z.boolean() }).strict().default({ includePersonalNotes: false }),
  // 期日が重なる日の数え方。既定は14日・1日5件・手間の合計4時間。
  dueLoad: z.object({ days: positive.max(DUE_LOAD_DAYS_MAX), maxItems: positive.max(1000), maxHours: z.number().min(0.25).max(24) }).strict().default({ ...DEFAULT_DUE_LOAD }),
  // 既定では未設定（自動ではまとめない）。日数を書くと、cycleが受け付けてからその日数を過ぎた依頼をまとめる。
  intake: z.object({ archiveAfterDays: z.number().int().min(INTAKE_ARCHIVE_MIN_DAYS).max(3650).nullable() }).strict().default({ archiveAfterDays: null }),
}).strict();
export function validateConfig(value: unknown): HubConfig {
  const c = configSchema.parse(value);
  c.vaultPath = expandPath(c.vaultPath); c.statePath = expandPath(c.statePath); c.logging.dir = expandPath(c.logging.dir);
  c.git = { ...c.git, repos: c.git.repos.map(r => ({ ...r, path: expandPath(r.path) })) };
  if (c.backup.dir !== null) c.backup = { ...c.backup, dir: expandPath(c.backup.dir) };
  if (c.backup.ageIdentity !== null) c.backup = { ...c.backup, ageIdentity: expandPath(c.backup.ageIdentity) };
  for (const outside of [c.statePath, c.logging.dir, ...(c.backup.dir !== null ? [c.backup.dir] : []), ...(c.backup.ageIdentity !== null ? [c.backup.ageIdentity] : [])]) {
    const rel = relative(c.vaultPath, outside);
    if (!rel || (!rel.startsWith('..' + '/') && rel !== '..' && !isAbsolute(rel))) throw new Error('ローカル状態・ログ・バックアップ先・バックアップの秘密鍵はVaultの外へ設定してください');
  }
  // バックアップ先は別の場所へ複製することがあるため、暗号化を解く秘密鍵を一緒に置かない。
  if (c.backup.dir !== null && c.backup.ageIdentity !== null) {
    const rel = relative(c.backup.dir, c.backup.ageIdentity);
    if (!rel || (!rel.startsWith('..' + '/') && rel !== '..' && !isAbsolute(rel))) throw new Error('バックアップの秘密鍵はバックアップ先の外へ設定してください');
  }
  return c;
}
/** 追加の伏せ字規則が使えない理由（本体が書いた文だけ。規則の中身は出さない）。 */
function patternReasons(error: ZodError): string {
  const reasons = error.issues.filter(i => i.code === 'custom' && i.path[0] === 'privacy' && i.path[1] === 'patterns' && i.path.at(-1) === 'pattern').map(i => `${i.path.map(String).join('.')}: ${i.message}`);
  return reasons.length ? `（${[...new Set(reasons)].slice(0, 5).join('／')}）` : '';
}
/** 設定ファイルへ上書きする値。入れ子は部分指定でよい。 */
export type ConfigOverrides = Partial<Omit<HubConfig, 'capture' | 'organize' | 'retrieve' | 'logging' | 'git' | 'synthesis' | 'ask' | 'research' | 'privacy' | 'backup' | 'calendar' | 'intake' | 'mcp' | 'dueLoad' | 'dedupe' | 'currentDraft'>> & {
  currentDraft?: Partial<NonNullable<HubConfig['currentDraft']>>;
  dedupe?: Partial<NonNullable<HubConfig['dedupe']>>;
  dueLoad?: Partial<NonNullable<HubConfig['dueLoad']>>;
  mcp?: Partial<NonNullable<HubConfig['mcp']>>;
  intake?: Partial<NonNullable<HubConfig['intake']>>;
  calendar?: Partial<NonNullable<HubConfig['calendar']>>;
  synthesis?: Partial<HubConfig['synthesis']>; ask?: Partial<HubConfig['ask']>; research?: Partial<NonNullable<HubConfig['research']>>;
  backup?: Partial<NonNullable<HubConfig['backup']>>; capture?: Partial<HubConfig['capture']>; git?: Partial<HubConfig['git']>; privacy?: Partial<HubConfig['privacy']>; retrieve?: Partial<HubConfig['retrieve']>; logging?: Partial<HubConfig['logging']>;
  organize?: Partial<Omit<HubConfig['organize'], 'llm'>> & { llm?: Partial<HubConfig['organize']['llm']> };
};
export async function loadConfig(path?: string, overrides: ConfigOverrides = {}): Promise<HubConfig> {
  const filename = expandPath(path ?? process.env.CONTEXT_HUB_CONFIG ?? '~/.config/context-hub/config.json');
  let raw: Record<string, any> = {};
  try { raw = JSON.parse(await readFile(filename, 'utf8')); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new Error('設定ファイルを読み取れません');
    if (!overrides.vaultPath) throw new Error('設定ファイル、または --vault で保存先を明示してください');
  }
  // 設定ファイルの中身はオブジェクトに限る（nullや配列などを読み進めて、型の例外をそのまま出さない）。
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('設定ファイルはJSONのオブジェクトにしてください');
  if (typeof (overrides.vaultPath ?? raw.vaultPath) !== 'string') throw new Error('vaultPath が必要です');
  if ((overrides.statePath ?? raw.statePath) !== undefined && typeof (overrides.statePath ?? raw.statePath) !== 'string') throw new Error('statePath は文字列にしてください');
  const defaults = defaultConfig(overrides.vaultPath ?? raw.vaultPath, overrides.statePath ?? raw.statePath);
  const c = { ...defaults, ...raw, ...overrides,
    capture: { ...defaults.capture, ...raw.capture, ...overrides.capture },
    organize: { ...defaults.organize, ...raw.organize, ...overrides.organize,
      llm: { ...defaults.organize.llm, ...raw.organize?.llm, ...overrides.organize?.llm } },
    retrieve: { ...defaults.retrieve, ...raw.retrieve, ...overrides.retrieve },
    logging: { ...defaults.logging, ...raw.logging, ...overrides.logging },
    git: { ...defaults.git, ...raw.git, ...overrides.git },
    synthesis: { ...defaults.synthesis, ...raw.synthesis, ...overrides.synthesis },
    ask: { ...defaults.ask, ...raw.ask, ...overrides.ask },
    research: { ...defaults.research, ...raw.research, ...overrides.research },
    privacy: { ...defaults.privacy, ...raw.privacy, ...overrides.privacy },
    backup: { ...defaults.backup, ...raw.backup, ...overrides.backup },
    // reviewDaysだけを書いた設定でも、projectRootsは既定（空）を使う。
    policy: { ...defaults.policy, ...raw.policy, ...overrides.policy },
    calendar: { enabled: false, reviewDates: false, titles: 'item', ...raw.calendar, ...overrides.calendar },
    intake: { archiveAfterDays: null, ...raw.intake, ...overrides.intake },
    mcp: { includePersonalNotes: false, ...raw.mcp, ...overrides.mcp },
    currentDraft: { ...DEFAULT_CURRENT_DRAFT, ...raw.currentDraft, ...overrides.currentDraft },
    dedupe: { ...DEFAULT_DEDUPE, ...raw.dedupe, ...overrides.dedupe },
    dueLoad: { ...DEFAULT_DUE_LOAD, ...raw.dueLoad, ...overrides.dueLoad },
  };
  // 値は秘密を含みうるので出さず、誤りのあるキーの場所だけを示す。
  let config: HubConfig;
  try { config = validateConfig(c); } catch (error) { throw new Error(error instanceof ZodError ? `設定のキー・型・値を確認してください: ${issuePaths(error).join('、')}${patternReasons(error)}` : error instanceof Error && (error.message.startsWith('ローカル状態') || error.message.startsWith('バックアップの秘密鍵')) ? error.message : '設定のキー・型・値、またはVaultと状態ディレクトリの分離を確認してください'); }
  return applyDayStart(config);
}
