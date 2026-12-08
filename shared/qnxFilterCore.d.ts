export interface FilterChipSpec {
  id: string;
  label: string;
  expr: string;
  tone?: 'neutral' | 'crit' | 'warn' | 'allow';
}

export interface FilterFieldSpec {
  name: string;
  kind: 'string' | 'number';
  hint: string;
  examples: string[];
}

export interface CompiledFilter<T = Record<string, unknown>> {
  valid: boolean;
  error?: string;
  predicate: (pkt: T) => boolean;
}

export interface FilterCompletionItem {
  kind: 'field' | 'op' | 'value' | 'logic' | 'snippet';
  label: string;
  detail: string;
  insertText: string;
  replaceStart: number;
  replaceEnd: number;
}

export const QUICK_FILTERS: FilterChipSpec[];
export const FILTER_FIELD_SPECS: FilterFieldSpec[];

export function getFieldValue(pkt: Record<string, unknown>, field: string): string | number;
export function compileDisplayFilter<T = Record<string, unknown>>(expr: string | null | undefined): CompiledFilter<T>;
export function getFilterCompletions(
  expr: string,
  packets?: Array<Record<string, unknown>>,
  limit?: number,
): FilterCompletionItem[];
