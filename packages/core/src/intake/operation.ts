import type { z } from 'zod';
import type { Vault } from '../storage.js';
import type { HubConfig } from '../types.js';

/** 依頼を処理するときに渡すもの。 */
export interface IntakeRunContext<Request> {
  config: HubConfig;
  vault: Vault;
  /** 受付ID（REQ-…）。処理の記録の`sourceEventId`に使い、同じ依頼の再送を1回の処理にまとめる。 */
  id: string;
  /** 形式を確かめた依頼。 */
  packet: Request;
}

/**
 * 受付が扱う依頼1種類の定義。登録表（`operations/index.ts`）に並べると、受付の操作名の一覧・依頼の形式・
 * 受領記録の結果の形式・処理の振り分け・端末向けの機能一覧（intake-features.jsonの`operations`）に載る。
 */
export interface IntakeOperation<Name extends string = string, Request extends z.ZodType<{ operation: Name; text: string }> = z.ZodType<{ operation: Name; text: string }>, Result extends z.ZodType = z.ZodType> {
  /** 操作名。依頼のfrontmatterの`operation`と、受領記録の`operation`。 */
  readonly operation: Name;
  /** 依頼の形式（frontmatterと本文の`text`）。`operation`は{@link operation}だけを受け付ける。 */
  readonly request: Request;
  /** 受領記録の`result`の形式。端末が読む形式のため、変えるときは端末との互換を確かめる。 */
  readonly result: Result;
  /** 本文の確かめ。省くと本文を空に限る（本人の確認だけの依頼）。断るときは例外を投げる。 */
  readonly checkText?: (text: string, packet: z.output<Request>, maxInputChars: number) => void;
  /** 依頼を処理し、受領記録の`result`を返す。同じ受付IDで再び呼ばれても、記録を増やさない（`deduped`）。 */
  readonly run: (context: IntakeRunContext<z.output<Request>>) => Promise<z.output<Result>>;
}

/** 依頼1種類の定義を書く（型を推論させるための恒等関数）。 */
export function defineOperation<const Name extends string, Request extends z.ZodType<{ operation: Name; text: string }>, Result extends z.ZodType>(definition: IntakeOperation<Name, Request, Result>): IntakeOperation<Name, Request, Result> {
  return definition;
}
