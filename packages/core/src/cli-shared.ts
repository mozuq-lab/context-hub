import type { Command } from 'commander';
import { open } from 'node:fs/promises';
import type { ConfigOverrides } from './config.js';
import { MockLlm } from './llm.js';
import { OpenClawInferLlm } from './infer.js';
import { synthesisLlmConfig } from './synthesis.js';
import { askLlmConfig } from './ask.js';
import { MockResearchAgent, OpenClawResearchAgent } from './research-agent.js';
import { hash } from './storage.js';
import { addMonthsClamped } from './item-decision-checks.js';
import type { HubConfig } from './types.js';

/** 全体のオプション（--config・--vault・--state）を反映した設定を読む。overridesはコマンドごとの上書き。 */
export type LoadConfig = (overrides?: ConfigOverrides) => Promise<HubConfig>;
/** コマンドを登録する関数。cli-program.tsが`--help`の並び順に呼ぶ。 */
export type RegisterCommand = (program: Command, config: LoadConfig) => void;

/** 文字列はそのまま（末尾が改行でなければ1つ足す）、それ以外はJSONで標準出力へ書く。 */
export const output = (value: unknown): void => {
  process.stdout.write(typeof value === 'string' ? value.replace(/\n?$/, '\n') : JSON.stringify(value, null, 2) + '\n');
};

export function positive(value: string): number {
  const n = Number(value);
  if (!Number.isSafeInteger(n) || n < 1) throw new Error('正の整数を指定してください');
  return n;
}

/** CLIで書く望む結果。引数の中の「\\n」を改行として読み、「\\\\」は「\\」1つとして読む（「C:\\\\new」のように書ける）。 */
export const outcomeArg = (value: string) => value.replace(/\\([\\n])/g, (_, c: string) => c === 'n' ? '\n' : '\\');

/** 日の引数（YYYY-MM-DDか、今日からの月数「3m」）。nameは断るときの日の呼び名。 */
export function dateOrMonthsArg(name: string, value: string, today: string): string {
  const months = /^(\d{1,2})m$/.exec(value);
  if (months) return addMonthsClamped(today, Number(months[1]));
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new Error(`${name}はYYYY-MM-DDか、1m・3mのような月数で指定してください`);
  return value;
}

/** 繰り返し指定できるオプションの値を配列に集める。 */
export const collect = (value: string, previous: string[]) => [...previous, value];

/** 本文を、引数・--file・標準入力のどれか1つから読む（UTF-8だけを受け付ける）。 */
export async function inputText(text: string | undefined, file: string | undefined, max: number): Promise<string> {
  if (text !== undefined && file) throw new Error('本文と --file は同時に指定できません');
  if (text !== undefined) return text;
  const stream = file ? (await open(file, 'r')).createReadStream() : process.stdin;
  if (!file && process.stdin.isTTY) throw new Error('本文、--file、または標準入力が必要です');
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for await (const chunk of stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      size += bytes.length;
      if (size > max * 4) throw new Error('入力が文字数上限を超えています');
      chunks.push(bytes);
    }
  } finally {
    if (file) stream.destroy();
  }
  try {
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks));
  } catch {
    throw new Error('文字コードがUTF-8ではありません。変換してから取り込んでください');
  }
}

/**
 * 確認したハッシュに結び付けたCLIの変更の受付ID。[history]は、その対象（人・プロジェクト）の変更の記録（古い順）。
 * 同じ確認内容の再実行（記録後・定義書込前の停止からの回復）には、最後の記録と同じ受付IDを使う。
 * 変更を戻した後にもう一度同じ変更をするとき（定義が同じhashへ戻るので、確認内容だけでは前の操作と見分けられない）は、
 * 最後の記録のIDを含めて別の操作にする（前の操作の重複として何も変えずに終わらせない）。
 * [base]は確認内容だけから作った受付ID（この関数を使う前の版が記録した形。回復のために同じものとして扱う）。
 */
export function cliEventId(base: string, history: readonly { id: string; source: string; source_event_id?: string | undefined }[]): string {
  const idAfter = (previous: string | undefined) => `cli:${hash(JSON.stringify([base, previous ?? 'none']))}`;
  const last = history.at(-1);
  if (last?.source === 'cli' && last.source_event_id !== undefined && (last.source_event_id === idAfter(history.at(-2)?.id) || last.source_event_id === base)) return last.source_event_id;
  return idAfter(last?.id);
}

/** 整理（organize・cycle）に使うモデル。 */
export const organizeClient = (c: HubConfig) => c.organize.llm.provider === 'mock' ? new MockLlm() : new OpenClawInferLlm(c.organize.llm);

/** 週次の統合に使うモデル。接続先は整理と同じで、思考の深さと出力の上限は統合用の設定を使う。 */
export const synthesisClient = (c: HubConfig) => c.organize.llm.provider === 'mock' ? new MockLlm() : new OpenClawInferLlm(synthesisLlmConfig(c));
/** 記録に聞くに使うクライアント。出力の上限だけを答えに合わせる（整理の上限では長い答えが失敗する）。 */
/** 調べてまとめるに使うエージェント。接続先（OpenClawの実行ファイル）は整理と同じ。モックの設定ではWebを調べない試験用のエージェント。 */
export const researchAgent = (c: HubConfig) => c.organize.llm.provider === 'mock' ? new MockResearchAgent() : new OpenClawResearchAgent(c.organize.llm.executable);
export const askClient = (c: HubConfig) => c.organize.llm.provider === 'mock' ? new MockLlm() : new OpenClawInferLlm(askLlmConfig(c));
