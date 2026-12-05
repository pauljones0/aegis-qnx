import {
  QUICK_FILTERS as CORE_QUICK_FILTERS,
  FILTER_FIELD_SPECS,
  compileDisplayFilter as compileCore,
  getFilterCompletions as getCoreCompletions,
  type CompiledFilter,
  type FilterChipSpec,
  type FilterCompletionItem,
} from '../../../shared/qnxFilterCore';
import type { QnxTracePacket } from './qnxDissector';

export type { CompiledFilter, FilterChipSpec, FilterCompletionItem };
export { FILTER_FIELD_SPECS };

export const QUICK_FILTERS: FilterChipSpec[] = CORE_QUICK_FILTERS;

export function compileDisplayFilter(expr: string): CompiledFilter<QnxTracePacket> {
  return compileCore(expr) as unknown as CompiledFilter<QnxTracePacket>;
}

export function getFilterCompletions(
  expr: string,
  packets: QnxTracePacket[] = [],
  limit = 9,
): FilterCompletionItem[] {
  return getCoreCompletions(expr, packets as unknown as Array<Record<string, unknown>>, limit);
}
