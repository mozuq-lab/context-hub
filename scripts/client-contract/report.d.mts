import type { ContractExcluded } from './excluded.mjs';

export type DartFailure = { file: string; name: string; message: string };
export type DartResults = { ran: number; finished: boolean; success: boolean; failed: DartFailure[]; notes: string[] };
export function readDartResults(text: string, root: string): DartResults;
export function brief(message: string): string;
export function contractReport(label: string, result: DartResults, excluded?: ContractExcluded[]): string;
export function annotation(level: 'error' | 'warning' | 'notice', title: string, message: string): string;
