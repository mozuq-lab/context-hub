import type { Command } from 'commander';
import { readInputs } from '../capture.js';
import { rebuildDashboard } from '../dashboard.js';
import { REVISIT_NOTE_CHARS, activeRevisits, revisitRoot, dueRevisits, readRecordRevisits, setRecordRevisit } from '../record-revisits.js';
import { Vault } from '../storage.js';
import type { HubConfig } from '../types.js';
import { output, type LoadConfig, type RegisterCommand } from '../cli-shared.js';

/** revisit: 記録（メモ・作業要約）に「また読む日」を付け、その日にHOMEへ戻す。 */
export const registerRevisit: RegisterCommand = (program, config) => {
  const revisit = program.command('revisit').description('メモ・作業要約に「また読む日」を付ける（読み返しの予約）。その日が来るとHOMEの「今日読み返す」に出て、読んだと報告するまで残る。予約は整理用のモデルにも別のAIへ渡す資料にも載せない');
  setCommand(revisit, config);
  doneCommand(revisit, config);
  cancelCommand(revisit, config);
  listCommand(revisit, config);
};

// 同じ操作を続けて実行しても記録を重ねない（前の記録がCLIの同じ操作なら、同じ受付IDで再送する）。
// 訂正のIDを指定しても、予約は元の入力に付くので、元の入力のIDで比べる。
async function revisitEvent(c: HubConfig, id: string, on: string | null, note: string | null): Promise<string> {
  const inputId = revisitRoot(await readInputs(c), id)?.id ?? id;
  const records = (await readRecordRevisits(new Vault(c))).records.filter(r => r.input_id === inputId)
    .sort((a, b) => Date.parse(a.decided_at) - Date.parse(b.decided_at) || a.id.localeCompare(b.id));
  const last = records.at(-1);
  return last && last.source === 'cli' && last.on === on && (last.note ?? null) === note && last.source_event_id ? last.source_event_id : `cli:revisit:${inputId}:${on ?? 'none'}:${last?.id ?? 'none'}`;
}

function setCommand(revisit: Command, config: LoadConfig): void {
  revisit.command('set <input-id>').description('また読む日を付ける。日を変える・ひとことを書き直すのも同じ（訂正のIDを指定しても元のメモに付く）')
    .requiredOption('--on <date>', '読み返す日（YYYY-MM-DD）')
    .option('--note <text>', `なぜ読み返すかのひとこと（1行${REVISIT_NOTE_CHARS}文字以内）`)
    .requiredOption('--confirm', '記録を確かめた本人による操作')
    .action(async (id, opts) => {
      const c = await config(), note = opts.note === undefined ? null : String(opts.note).normalize('NFC');
      const result = await setRecordRevisit(c, { inputId: id, on: opts.on, note, source: 'cli', sourceEventId: await revisitEvent(c, id, opts.on, note) });
      await rebuildDashboard(c);
      output(result);
    });
}

function doneCommand(revisit: Command, config: LoadConfig): void {
  revisit.command('done <input-id>').description('読み返したと報告して、予約を外す')
    .requiredOption('--confirm', '記録を読んだ本人による操作')
    .action(async id => {
      const c = await config();
      const result = await setRecordRevisit(c, { inputId: id, on: null, reason: 'read', source: 'cli', sourceEventId: await revisitEvent(c, id, null, null) });
      await rebuildDashboard(c);
      output(result);
    });
}

function cancelCommand(revisit: Command, config: LoadConfig): void {
  revisit.command('cancel <input-id>').description('読み返さずに予約を取りやめる')
    .requiredOption('--confirm', '記録を確かめた本人による操作')
    .action(async id => {
      const c = await config();
      const result = await setRecordRevisit(c, { inputId: id, on: null, reason: 'cancelled', source: 'cli', sourceEventId: await revisitEvent(c, id, null, null) });
      await rebuildDashboard(c);
      output(result);
    });
}

function listCommand(revisit: Command, config: LoadConfig): void {
  revisit.command('list').description('その日が来た読み返し（今日以前）と、この先の予約')
    .option('--all', 'この先の予約も一覧にする')
    .action(async opts => {
      const c = await config(), records = (await readRecordRevisits(new Vault(c))).records, inputs = await readInputs(c);
      const { due, upcoming, missing } = dueRevisits(records, inputs, c.timezone);
      output({
        due, upcoming, missing,
        ...(opts.all ? { reserved: [...activeRevisits(records).values()].sort((a, b) => a.on.localeCompare(b.on)).map(r => ({ input_id: r.input_id, on: r.on, note: r.note ?? null, path: inputs.find(i => i.id === r.input_id)?.path ?? null })) } : {}),
      });
    });
}
