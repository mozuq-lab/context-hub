import type { HubConfig } from './types.js';

/** 似た行のまとめで、言い換えをAIに判定させる設定（item-dedupe.ts）。設定の読み込みから重い依存を引かないよう分けて置く。 */
export interface DedupeSettings { enabled: boolean; timeoutSec: number; maxRows: number }
/** 既定で有効。1回に渡す行は120行まで、待つのは60秒まで。 */
export const DEFAULT_DEDUPE: DedupeSettings = { enabled: true, timeoutSec: 60, maxRows: 120 };
export function dedupeSettings(config: Pick<HubConfig, 'dedupe'>): DedupeSettings { return { ...DEFAULT_DEDUPE, ...config.dedupe }; }
