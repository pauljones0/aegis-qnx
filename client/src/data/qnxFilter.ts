import type { QnxTracePacket } from './qnxDissector';

export interface FilterChipSpec {
  id: string;
  label: string;
  expr: string;
  tone?: 'neutral' | 'crit' | 'warn' | 'allow';
}

export const QUICK_FILTERS: FilterChipSpec[] = [
  { id: 'all', label: 'All Frames', expr: '' },
  { id: 'eperm', label: 'EPERM Denied', expr: 'err == EPERM', tone: 'crit' },
  { id: 'watchdog', label: '35ms Watchdog', expr: 'proto == PULSE', tone: 'warn' },
  { id: 'signals', label: 'Signals & Respawns', expr: 'proto == SIGNAL || proto == PROCMGR', tone: 'crit' },
  { id: 'uid200', label: 'UID 200 Spoof', expr: 'uid == 200', tone: 'warn' },
  { id: 'brake', label: 'Brake Channel', expr: 'dst contains actuator || src contains brake', tone: 'allow' },
  { id: 'mono', label: 'Monolithic Baseline', expr: 'arch == mono', tone: 'crit' },
];

export interface CompiledFilter {
  valid: boolean;
  error?: string;
  predicate: (pkt: QnxTracePacket) => boolean;
}

type Token =
  | { type: 'and' }
  | { type: 'or' }
  | { type: 'not' }
  | { type: 'lparen' }
  | { type: 'rparen' }
  | { type: 'op'; value: '==' | '!=' | '>=' | '<=' | '>' | '<' | 'contains' | '~' }
  | { type: 'word'; value: string };

const KNOWN_FIELDS = new Set([
  'proto',
  'src',
  'dst',
  'pid',
  'uid',
  'prio',
  'tick',
  'err',
  'status',
  'sig',
  'signal',
  'ability',
  'arch',
  'op',
  'info',
  'severity',
  'len',
]);

function tokenize(input: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = input.length;

  while (i < n) {
    if (/\s/.test(input[i])) {
      i += 1;
      continue;
    }
    const two = input.slice(i, i + 2);
    if (two === '&&') {
      tokens.push({ type: 'and' });
      i += 2;
      continue;
    }
    if (two === '||') {
      tokens.push({ type: 'or' });
      i += 2;
      continue;
    }
    if (two === '==' || two === '!=' || two === '>=' || two === '<=') {
      tokens.push({ type: 'op', value: two });
      i += 2;
      continue;
    }
    const ch = input[i];
    if (ch === '(') {
      tokens.push({ type: 'lparen' });
      i += 1;
      continue;
    }
    if (ch === ')') {
      tokens.push({ type: 'rparen' });
      i += 1;
      continue;
    }
    if (ch === '!') {
      tokens.push({ type: 'not' });
      i += 1;
      continue;
    }
    if (ch === '>' || ch === '<' || ch === '~') {
      tokens.push({ type: 'op', value: ch });
      i += 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let val = '';
      while (i < n && input[i] !== quote) {
        val += input[i];
        i += 1;
      }
      if (i >= n) throw new Error(`Unterminated string literal`);
      i += 1;
      tokens.push({ type: 'word', value: val });
      continue;
    }

    let word = '';
    while (i < n && !/[\s()!&|=<>~]/.test(input[i])) {
      word += input[i];
      i += 1;
    }
    const lower = word.toLowerCase();
    if (lower === 'and') tokens.push({ type: 'and' });
    else if (lower === 'or') tokens.push({ type: 'or' });
    else if (lower === 'not') tokens.push({ type: 'not' });
    else if (lower === 'contains' || lower === 'matches') tokens.push({ type: 'op', value: 'contains' });
    else tokens.push({ type: 'word', value: word });
  }
  return tokens;
}

function getFieldValue(pkt: QnxTracePacket, field: string): string | number {
  switch (field) {
    case 'proto':
      return pkt.proto;
    case 'src':
      return `${pkt.src} ${pkt.srcPid}`;
    case 'dst':
      return `${pkt.dst} ${pkt.dstPid ?? ''}`;
    case 'pid':
      return pkt.srcPid;
    case 'uid':
      return pkt.srcUid;
    case 'prio':
      return pkt.srcPrio;
    case 'tick':
      return pkt.tick;
    case 'err':
    case 'status':
      return pkt.errCode;
    case 'sig':
    case 'signal':
      return pkt.sigNum;
    case 'ability':
      return `${pkt.abilityName} ${pkt.abilityMask}`;
    case 'arch':
      return pkt.arch;
    case 'op':
      return pkt.op;
    case 'info':
      return pkt.info;
    case 'severity':
      return pkt.severity;
    case 'len':
      return pkt.len;
    default:
      return '';
  }
}

function evalComparison(
  pkt: QnxTracePacket,
  field: string,
  op: '==' | '!=' | '>=' | '<=' | '>' | '<' | 'contains' | '~',
  rhsRaw: string,
): boolean {
  // Handle dstPid match seamlessly on pid==
  if (field === 'pid' && (op === '==' || op === '!=')) {
    const rhsNum = Number(rhsRaw);
    const match = pkt.srcPid === rhsNum || pkt.dstPid === rhsNum;
    return op === '==' ? match : !match;
  }

  const raw = getFieldValue(pkt, field);
  const rhsLower = rhsRaw.toLowerCase();

  if (op === 'contains' || op === '~') {
    return String(raw).toLowerCase().includes(rhsLower);
  }

  if (typeof raw === 'number') {
    const rhsNum = Number(rhsRaw);
    if (Number.isNaN(rhsNum)) return false;
    switch (op) {
      case '==':
        return raw === rhsNum;
      case '!=':
        return raw !== rhsNum;
      case '>=':
        return raw >= rhsNum;
      case '<=':
        return raw <= rhsNum;
      case '>':
        return raw > rhsNum;
      case '<':
        return raw < rhsNum;
    }
  }

  const lhsLower = String(raw).toLowerCase();
  if (op === '==') {
    // Allow src==infotainment or exact match
    if (field === 'src' || field === 'dst') {
      return lhsLower === rhsLower || lhsLower.includes(rhsLower);
    }
    return lhsLower === rhsLower;
  }
  if (op === '!=') {
    if (field === 'src' || field === 'dst') {
      return !lhsLower.includes(rhsLower);
    }
    return lhsLower !== rhsLower;
  }
  return false;
}

function freeTextMatch(pkt: QnxTracePacket, needleLower: string): boolean {
  return (
    pkt.proto.toLowerCase().includes(needleLower) ||
    pkt.src.toLowerCase().includes(needleLower) ||
    pkt.dst.toLowerCase().includes(needleLower) ||
    pkt.op.toLowerCase().includes(needleLower) ||
    pkt.errCode.toLowerCase().includes(needleLower) ||
    pkt.abilityName.toLowerCase().includes(needleLower) ||
    pkt.info.toLowerCase().includes(needleLower) ||
    String(pkt.srcPid).includes(needleLower) ||
    String(pkt.dstPid ?? '').includes(needleLower) ||
    `t${pkt.tick}`.includes(needleLower)
  );
}

export function compileDisplayFilter(expr: string): CompiledFilter {
  const trimmed = expr.trim();
  if (!trimmed) {
    return { valid: true, predicate: () => true };
  }

  try {
    const tokens = tokenize(trimmed);
    if (tokens.length === 0) return { valid: true, predicate: () => true };

    let pos = 0;
    const peek = (): Token | undefined => tokens[pos];
    const consume = (): Token => tokens[pos++];

    const parseOr = (): ((p: QnxTracePacket) => boolean) => {
      let left = parseAnd();
      while (peek()?.type === 'or') {
        consume();
        const right = parseAnd();
        const prevLeft = left;
        left = (p) => prevLeft(p) || right(p);
      }
      return left;
    };

    const parseAnd = (): ((p: QnxTracePacket) => boolean) => {
      let left = parseNot();
      while (peek()?.type === 'and') {
        consume();
        const right = parseNot();
        const prevLeft = left;
        left = (p) => prevLeft(p) && right(p);
      }
      return left;
    };

    const parseNot = (): ((p: QnxTracePacket) => boolean) => {
      if (peek()?.type === 'not') {
        consume();
        const inner = parseNot();
        return (p) => !inner(p);
      }
      return parsePrimary();
    };

    const parsePrimary = (): ((p: QnxTracePacket) => boolean) => {
      const tok = peek();
      if (!tok) throw new Error('Unexpected end of filter');

      if (tok.type === 'lparen') {
        consume();
        const inner = parseOr();
        const close = consume();
        if (!close || close.type !== 'rparen') throw new Error('Missing closing ")"');
        return inner;
      }

      if (tok.type === 'word') {
        consume();
        const nextTok = peek();
        if (nextTok?.type === 'op') {
          consume();
          const rhsTok = consume();
          if (!rhsTok || rhsTok.type !== 'word') {
            throw new Error(`Expected value after "${nextTok.value}"`);
          }
          const field = tok.value.toLowerCase();
          if (!KNOWN_FIELDS.has(field)) {
            throw new Error(`Unknown field "${tok.value}"`);
          }
          return (p) => evalComparison(p, field, nextTok.value, rhsTok.value);
        }
        const needle = tok.value.toLowerCase();
        return (p) => freeTextMatch(p, needle);
      }

      throw new Error(`Unexpected token "${tok.type}"`);
    };

    const predicate = parseOr();
    if (pos < tokens.length) {
      throw new Error(`Unexpected trailing operator/token`);
    }
    return { valid: true, predicate };
  } catch (err) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : 'Invalid filter syntax',
      predicate: () => true,
    };
  }
}
