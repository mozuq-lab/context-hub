import { readRecordRevisits, dueRevisits, REVISIT_HOME_LIMIT, REVISIT_OVERDUE_DAYS } from '../record-revisits.js';
import type { EffectiveInput } from '../effective-inputs.js';
import type { Vault } from '../storage.js';
import type { HubConfig } from '../types.js';
import { clip, plain } from './shared.js';

/**
 * HOMEの「今日読み返す」の欄。本人が「また読む日」を付けた記録のうち、その日が来たもの（今日以前で、まだ読んだと報告していないもの）。
 * 読み返す日の古い順に{@link REVISIT_HOME_LIMIT}件まで並べ、残りは件数だけ示す。予約がなければ空。記録の不正はerrorsへ足す（欄は作らない）。
 */
export async function revisitSection(config: HubConfig, vault: Vault, errors: string[], { clock, effective }: { clock: Date; effective: EffectiveInput[] }): Promise<string> {
  let read: Awaited<ReturnType<typeof readRecordRevisits>>;
  try { read = await readRecordRevisits(vault); } catch { errors.push('- 読み返しの予約の記録を走査できません（`ctx doctor`で確認してください）'); return ''; }
  for (const path of read.problems) errors.push(`- [読み返しの予約の記録が不正です](${path})`);
  const inputs = effective.flatMap(u => [u.chain.root, ...u.chain.revisions]);
  const { due, missing } = dueRevisits(read.records, inputs, config.timezone, clock);
  if (!due.length && !missing) return '';
  const rows = due.slice(0, REVISIT_HOME_LIMIT).map(r => {
    const late = r.overdueDays >= REVISIT_OVERDUE_DAYS ? `・${r.overdueDays}日過ぎています` : r.overdueDays > 0 ? `・${r.overdueDays}日前の予約日` : '';
    return `- [${clip(r.title, 60)}](${r.path}) — ${r.reservedOn}に予約${r.note ? `「${plain(r.note)}」` : ''}${late} / ${r.inputId}`;
  });
  const more = due.length > REVISIT_HOME_LIMIT ? `\n- ほか${due.length - REVISIT_HOME_LIMIT}件（アプリのホームか\`ctx revisit list\`で確認できます）` : '';
  const lost = missing ? `\n- 元の記録が見つからない予約 ${missing}件（同期を待つか、\`ctx revisit list --all\`で確かめて\`ctx revisit cancel\`で外してください）` : '';
  return `## 今日読み返す（${due.length}件）\n本人が「また読む日」を付けた記録です。読んだらアプリの「読んだ」か\`ctx revisit done <入力ID> --confirm\`で外し、まだなら日を進めてください。${rows.length ? `\n${rows.join('\n')}` : ''}${more}${lost}`;
}
