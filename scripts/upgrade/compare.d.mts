export interface UpgradeItem { key: string; section: string; text: string; label?: string; resolution: unknown; [mark: string]: unknown }
export interface UpgradeSnapshot { files: Record<string, string>; lists: Record<string, { items?: UpgradeItem[]; folds?: { key: string; into: { key: string } }[] }>; texts: Record<string, string> }
export interface IntendedChange { file?: RegExp; item?: RegExp; issue?: RegExp; reason: string; since: string }
export const generated: RegExp[];
export const intended: IntendedChange[];
export function snapshot(vaultPath: string): Promise<UpgradeSnapshot>;
export function isGenerated(path: string): boolean;
export function withoutTimes(text: string): string;
export function compareUpgrade(before: UpgradeSnapshot, after: UpgradeSnapshot, rules?: IntendedChange[]): string[];
export function compareNames(before: UpgradeSnapshot, after: UpgradeSnapshot, names: string[]): string[];
export function compareSettled(first: UpgradeSnapshot, second: UpgradeSnapshot): string[];
export function newIssues(before: string[], after: string[], rules?: IntendedChange[]): string[];
export function changedLines(before: UpgradeSnapshot, after: UpgradeSnapshot): string[];
