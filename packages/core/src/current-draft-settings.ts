import type { HubConfig } from './types.js';

/** 現在地の下書きをAIに作らせる設定（current-drafts.ts）。設定の読み込みから重い依存を引かないよう分けて置く。 */
export interface CurrentDraftSettings { enabled: boolean; intervalDays: number; timeoutSec: number }
/** 既定で有効。モデルを呼ぶのは7日に1回まで、待つのは90秒まで。 */
export const DEFAULT_CURRENT_DRAFT: CurrentDraftSettings = { enabled: true, intervalDays: 7, timeoutSec: 90 };
export function currentDraftSettings(config: Pick<HubConfig, 'currentDraft'>): CurrentDraftSettings { return { ...DEFAULT_CURRENT_DRAFT, ...config.currentDraft }; }
