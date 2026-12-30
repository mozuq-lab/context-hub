import { z } from 'zod';
import { DAY_START_MAX } from './day-rule.js';
import { Vault } from './storage.js';
import type { HubConfig } from './types.js';

/** アプリの好みの「1日の区切り」（client-preferencesのday）。starts_atは区切りの時刻（0〜6時）。 */
export const dayStartValue = z.object({ starts_at: z.number().int().min(0).max(DAY_START_MAX) }).strict();
const preferencesPath = '90_system/client-preferences.json';

/**
 * アプリの設定で決めた1日の区切りを、設定（config）へ反映する（configを書き換えて返す）。本人が端末で決めた値を、設定ファイルのdayStartHourより優先する。
 * 決めていない・まだVaultがない・記録を読めないときは、今の値のまま。ほかのまとまりが読めなくても、区切りだけは読む。
 */
export async function applyDayStart<T extends HubConfig>(config: T): Promise<T> {
  try {
    const raw = await new Vault(config).read(preferencesPath);
    const value = raw === undefined ? undefined : dayStartValue.safeParse(JSON.parse(raw)?.groups?.day?.value);
    if (value?.success) config.dayStartHour = value.data.starts_at;
  } catch { /* 読めない記録は、好みとして読むところ（doctor・受付）が扱う。 */ }
  return config;
}

/** プロジェクトごとの、NOWと項目一覧の日付をどの区切りで数えたか（区切りの変わり目を見つけるための派生物。端末は読まない）。 */
export const nowDayStartsPath = '90_system/now-day-starts.json';
const nowDayStartsSchema = z.object({ schema_version: z.literal(1), projects: z.record(z.string(), z.object({ hour: z.number().int(), generated_at: z.string() }).strict()) }).strict();
/** 読めない記録は空とみなす（NOWをもう一度作り直せば済むため）。 */
export async function readNowDayStarts(vault: Vault): Promise<z.infer<typeof nowDayStartsSchema>['projects']> {
  try { return nowDayStartsSchema.parse(JSON.parse((await vault.read(nowDayStartsPath)) ?? 'null')).projects; } catch { return {}; }
}
/** Writerロックを持つ呼び出し元から、項目一覧を書いた直後に使う。generatedAtは項目一覧の生成時点（この記録を書かない前の版が作り直したことも、食い違いで分かる）。 */
export async function recordNowDayStartLocked(vault: Vault, projectId: string, hour: number, generatedAt: string): Promise<void> {
  const projects = { ...await readNowDayStarts(vault), [projectId]: { hour, generated_at: generatedAt } };
  await vault.write(nowDayStartsPath, JSON.stringify({ schema_version: 1, projects }) + '\n');
}
