export type ContractExcluded = { client: string; test: string; reason: string };
export const excluded: ContractExcluded[];
export function excludedFor(client: string): ContractExcluded[];
export function nameFilter(client: string): string | undefined;
