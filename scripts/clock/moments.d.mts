export const moments: Record<string, { title: string; at: (now: number) => number }>;
export function parseMoment(value: string, now: number): number;
export function label(ms: number): string;
export type FirstFailure = { kind: 'now' | 'flaky' } | { kind: 'time' | 'date'; at: number };
export function firstFailure(now: number, target: number, fails: (at: number) => Promise<boolean>): Promise<FirstFailure>;
