import type { FirstFailure } from './moments.mjs';

export type ClockResult = { file: string; name: string; status: string; message: string };
export type ClockExcluded = { file: string; test?: string; reason: string };
export type ClockJudgement = { ran: number; notRun: number; errors: string[]; failed: ClockResult[]; skipped: ClockResult[]; passing: ClockExcluded[]; ok: boolean };
export function readResults(json: unknown, relative: (path: string) => string): ClockResult[];
export function judge(results: ClockResult[], excluded: ClockExcluded[], errors?: string[]): ClockJudgement;
export function resultReport(title: string, r: ClockJudgement): string;
export function sinceText(found?: FirstFailure): string;
export function sinceLine(t: ClockResult, found?: FirstFailure): string;
