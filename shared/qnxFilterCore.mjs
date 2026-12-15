/**
 * Shared Wireshark-style display filter compiler & autocomplete engine for QNX 8.0 traces.
 * Pure ESM (zero dependencies) used identically by bin/qnxshark.mjs CLI and Vite Web UI.
 */

export const QUICK_FILTERS = [
  { id: 'all', label: 'All Frames', expr: '', tone: 'neutral' },
  { id: 'eperm', label: 'EPERM / ESRCH', expr: 'err == EPERM || err == ESRCH', tone: 'crit' },
  { id: 'motor', label: 'Motor Drive', expr: 'dst contains motor || src contains motor', tone: 'allow' },
  { id: 'watchdog', label: '35ms Watchdog', expr: 'proto == PULSE', tone: 'warn' },
  { id: 'signals', label: 'Signals & Respawns', expr: 'proto == SIGNAL || proto == PROCMGR', tone: 'crit' },
  { id: 'uid200', label: 'UID 200 Spoof', expr: 'uid == 200', tone: 'warn' },
  { id: 'wire', label: 'C11 Wire Taps', expr: 'source == wire', tone: 'allow' },
  { id: 'mono', label: 'Single-process', expr: 'arch == mono', tone: 'crit' },
];

export const FILTER_FIELD_SPECS = [
  { name: 'proto', kind: 'string', hint: 'Trace class / protocol', examples: ['ABILITY', 'SEC', 'SIGNAL', 'PULSE', 'PROCMGR', 'RESMGR', 'SCHED', 'USER', 'COMM', 'MONO'] },
  { name: 'err', kind: 'string', hint: 'Return code / kernel signal', examples: ['EPERM', 'ESRCH', 'SIGKILL', 'SIGSEGV', 'EOK', 'COLLISION', 'STALLED'] },
  { name: 'status', kind: 'string', hint: 'Alias for err', examples: ['EPERM', 'ESRCH', 'EOK'] },
  { name: 'src', kind: 'string', hint: 'Source process or resource path', examples: ['aegis-infotainment', 'aegis-planner', 'aegis-lidar', 'aegis-brake', 'aegis-motor', 'aegis-guardian'] },
  { name: 'dst', kind: 'string', hint: 'Destination /dev/aegis/* or process', examples: ['/dev/aegis/motor', '/dev/aegis/actuator', '/dev/aegis/lidar', 'procmgr'] },
  { name: 'pid', kind: 'number', hint: 'Source or target PID', examples: ['1'] },
  { name: 'uid', kind: 'number', hint: 'Caller UID (101..105 safety, 200 IVI)', examples: ['200', '101', '102', '103', '105', '0'] },
  { name: 'prio', kind: 'number', hint: 'Neutrino priority (2s..20r)', examples: ['18', '17', '16', '14', '10', '2'] },
  { name: 'tick', kind: 'number', hint: 'Simulation tick number', examples: ['21', '22', '26'] },
  { name: 'ability', kind: 'string', hint: 'QNX kernel ability / secpol rule', examples: ['aegis/brake_write', 'aegis/motor_write', 'aegis/lidar_read', 'shm_open_handle'] },
  { name: 'source', kind: 'string', hint: 'Origin layer (wire | kev | crafted)', examples: ['wire', 'kev', 'crafted'] },
  { name: 'corr', kind: 'number', hint: 'C11 <-> .kev correlation ID', examples: ['1'] },
  { name: 'arch', kind: 'string', hint: 'qnx or mono baseline', examples: ['qnx', 'mono'] },
  { name: 'sig', kind: 'number', hint: 'POSIX signal number (9, 11)', examples: ['9', '11'] },
  { name: 'signal', kind: 'number', hint: 'Alias for sig', examples: ['9', '11'] },
  { name: 'op', kind: 'string', hint: 'devctl opcode / kernel operation', examples: ['DCMD_AEGIS_SET_TORQUE', 'DCMD_AEGIS_SET_CMD', 'DCMD_AEGIS_GET_LIDAR_SHM', 'AEGIS_SHM_HIJACK_DENIED'] },
  { name: 'info', kind: 'string', hint: 'Dissected summary text', examples: ['EPERM', 'WATCHDOG', 'SPORADIC', 'shm_open_handle'] },
  { name: 'severity', kind: 'string', hint: 'nominal | allow | warn | crit', examples: ['crit', 'warn', 'allow', 'nominal'] },
  { name: 'dcmd', kind: 'number', hint: 'Numeric devctl code', examples: ['0x400405', '0x400403'] },
  { name: 'cpu', kind: 'number', hint: 'SMP core ID', examples: ['0', '1'] },
  { name: 'delta', kind: 'number', hint: 'Microsecond delta from prior frame', examples: ['1000'] },
  { name: 'len', kind: 'number', hint: 'Payload byte length', examples: ['40', '72', '24'] },
  { name: 'no', kind: 'number', hint: 'Packet sequence number', examples: ['1'] },
  { name: 'time', kind: 'number', hint: 'Timestamp in seconds', examples: ['1.05'] },
];

const KNOWN_FIELDS = new Set(FILTER_FIELD_SPECS.map((f) => f.name));
const NUMERIC_FIELDS = new Set(
  FILTER_FIELD_SPECS.filter((f) => f.kind === 'number').map((f) => f.name),
);

function tokenize(input) {
  const tokens = [];
  let i = 0;
  const n = input.length;
  const addToken = (token) => {
    tokens.push(token);
    if (tokens.length > 512) throw new Error('Filter exceeds the 512-token limit');
  };

  while (i < n) {
    if (/\s/.test(input[i])) {
      i += 1;
      continue;
    }
    const two = input.slice(i, i + 2);
    if (two === '&&') {
      addToken({ type: 'and' });
      i += 2;
      continue;
    }
    if (two === '||') {
      addToken({ type: 'or' });
      i += 2;
      continue;
    }
    if (two === '==' || two === '!=' || two === '>=' || two === '<=') {
      addToken({ type: 'op', value: two });
      i += 2;
      continue;
    }
    const ch = input[i];
    if (ch === '(') {
      addToken({ type: 'lparen' });
      i += 1;
      continue;
    }
    if (ch === ')') {
      addToken({ type: 'rparen' });
      i += 1;
      continue;
    }
    if (ch === '!') {
      addToken({ type: 'not' });
      i += 1;
      continue;
    }
    if (ch === '>' || ch === '<' || ch === '~') {
      addToken({ type: 'op', value: ch });
      i += 1;
      continue;
    }
    if (ch === '=' || ch === '&' || ch === '|') {
      throw new Error(`Incomplete operator '${ch}' — use ==, !=, &&, or ||`);
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let val = '';
      while (i < n && input[i] !== quote) {
        if (input[i] === '\\') {
          i += 1;
          if (i >= n || !['"', "'", '\\'].includes(input[i])) throw new Error('Invalid backslash escape in string literal');
        }
        val += input[i];
        i += 1;
      }
      if (i >= n) throw new Error('Unterminated string literal');
      i += 1;
      addToken({ type: 'word', value: val });
      continue;
    }

    let word = '';
    while (i < n && !/[\s()!&|=<>~]/.test(input[i])) {
      word += input[i];
      i += 1;
    }
    if (word.length === 0) {
      throw new Error(`Unexpected token '${input[i]}'`);
    }
    const lower = word.toLowerCase();
    if (lower === 'and') addToken({ type: 'and' });
    else if (lower === 'or') addToken({ type: 'or' });
    else if (lower === 'not') addToken({ type: 'not' });
    else if (lower === 'contains' || lower === 'matches') addToken({ type: 'op', value: 'contains' });
    else addToken({ type: 'word', value: word });
  }
  return tokens;
}

function resolvePacketSource(pkt) {
  if (pkt.sourceTag) return pkt.sourceTag;
  if (pkt.kevClass !== undefined && pkt.kevClass !== null) return 'kev';
  return 'wire';
}

export function getFieldValue(pkt, field) {
  switch (field) {
    case 'proto':
      return pkt.proto ?? '';
    case 'src':
      return pkt.src ?? '';
    case 'dst':
      return pkt.dst ?? '';
    case 'pid':
      return pkt.srcPid ?? 0;
    case 'uid':
      return pkt.srcUid ?? 0;
    case 'prio':
      return pkt.srcPrio ?? 0;
    case 'tick':
      return pkt.tick ?? 0;
    case 'delta':
      return pkt.deltaUs ?? 0;
    case 'cpu':
      return pkt.cpu ?? 0;
    case 'dcmd':
      return pkt.dcmd ?? 0;
    case 'no':
      return pkt.no ?? 0;
    case 'time':
      return pkt.tSec ?? 0;
    case 'err':
    case 'status':
      return pkt.errCode ?? '';
    case 'sig':
    case 'signal':
      return pkt.sigNum ?? 0;
    case 'ability':
      return `${pkt.abilityName ?? ''} ${pkt.abilityMask ?? ''}`;
    case 'arch':
      return pkt.arch ?? 'qnx';
    case 'source':
      return resolvePacketSource(pkt);
    case 'corr':
      return pkt.corrId ?? 0;
    case 'op':
      return pkt.op ?? '';
    case 'info':
      return pkt.info ?? '';
    case 'severity':
      return pkt.severity ?? 'nominal';
    case 'len':
      return pkt.len ?? 0;
    default:
      return '';
  }
}

function makeComparisonPredicate(field, op, rhsRaw) {
  const rhsLower = rhsRaw.toLowerCase();
  const rhsUpper = rhsRaw.toUpperCase();
  const rhsNum = Number(rhsRaw);

  if (NUMERIC_FIELDS.has(field) && (!Number.isFinite(rhsNum) || rhsRaw.trim() === '')) {
    throw new Error(`Numeric value expected for '${field}' (got '${rhsRaw}')`);
  }

  if (field === 'proto' && op === '==') return (p) => p.proto === rhsUpper;
  if (field === 'proto' && op === '!=') return (p) => p.proto !== rhsUpper;
  if ((field === 'err' || field === 'status') && op === '==') return (p) => String(p.errCode ?? '').toUpperCase() === rhsUpper;
  if ((field === 'err' || field === 'status') && op === '!=') return (p) => String(p.errCode ?? '').toUpperCase() !== rhsUpper;
  if (field === 'arch' && op === '==') return (p) => (p.arch ?? 'qnx') === rhsLower;
  if (field === 'arch' && op === '!=') return (p) => (p.arch ?? 'qnx') !== rhsLower;
  if (field === 'ability' && op === '==') return (p) => String(p.abilityName ?? '').toLowerCase() === rhsLower;
  if (field === 'ability' && op === '!=') return (p) => String(p.abilityName ?? '').toLowerCase() !== rhsLower;
  if (field === 'source' && op === '==') return (p) => resolvePacketSource(p) === rhsLower;
  if (field === 'source' && op === '!=') return (p) => resolvePacketSource(p) !== rhsLower;
  if (field === 'uid' && op === '==') return (p) => (p.srcUid ?? 0) === rhsNum;
  if (field === 'tick' && op === '==') return (p) => (p.tick ?? 0) === rhsNum;
  if (field === 'tick' && op === '>=') return (p) => (p.tick ?? 0) >= rhsNum;
  if (field === 'tick' && op === '<=') return (p) => (p.tick ?? 0) <= rhsNum;

  return (p) => evalComparison(p, field, op, rhsLower, rhsNum);
}

function evalComparison(pkt, field, op, rhsLower, rhsNum) {
  if (field === 'pid' && (op === '==' || op === '!=')) {
    const match = pkt.srcPid === rhsNum || pkt.dstPid === rhsNum;
    return op === '==' ? match : !match;
  }

  const raw = getFieldValue(pkt, field);

  if (op === 'contains' || op === '~') {
    return String(raw).toLowerCase().includes(rhsLower);
  }

  if (typeof raw === 'number') {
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

  const endpointEquality = field === 'src' || field === 'dst'
    ? String(field === 'src' ? pkt.src ?? '' : pkt.dst ?? '').toLowerCase()
    : null;
  const lhsLower = endpointEquality ?? String(raw).toLowerCase();
  if (op === '==') {
    if (rhsLower === '') return lhsLower === '';
    if (endpointEquality !== null) return lhsLower === rhsLower || lhsLower.includes(rhsLower);
    return lhsLower === rhsLower;
  }
  if (op === '!=') {
    if (rhsLower === '') return lhsLower !== '';
    if (endpointEquality !== null) return !lhsLower.includes(rhsLower);
    return lhsLower !== rhsLower;
  }
  return false;
}

function freeTextMatch(pkt, needleLower) {
  return (
    String(pkt.proto ?? '').toLowerCase().includes(needleLower) ||
    String(pkt.src ?? '').toLowerCase().includes(needleLower) ||
    String(pkt.dst ?? '').toLowerCase().includes(needleLower) ||
    String(pkt.op ?? '').toLowerCase().includes(needleLower) ||
    String(pkt.errCode ?? '').toLowerCase().includes(needleLower) ||
    String(pkt.abilityName ?? '').toLowerCase().includes(needleLower) ||
    String(pkt.info ?? '').toLowerCase().includes(needleLower) ||
    String(pkt.srcUid ?? '').includes(needleLower) ||
    String(pkt.srcPid ?? '').includes(needleLower) ||
    String(pkt.dstPid ?? '').includes(needleLower) ||
    `t${pkt.tick}`.includes(needleLower)
  );
}

/**
 * Compile a Wireshark-style display filter expression into a predicate.
 * @param {string} expr
 */
export function compileDisplayFilter(expr) {
  const source = String(expr ?? '');
  const trimmed = source.trim();
  if (!trimmed) {
    return { valid: true, predicate: () => true };
  }
  if (source.length > 4096) {
    return { valid: false, error: 'Filter exceeds the 4096-character limit', predicate: () => true };
  }

  try {
    const tokens = tokenize(trimmed);
    if (tokens.length === 0) return { valid: true, predicate: () => true };

    let pos = 0;
    let recursionDepth = 0;
    const peek = () => tokens[pos];
    const consume = () => tokens[pos++];
    const enterNested = () => {
      recursionDepth += 1;
      if (recursionDepth > 64) throw new Error('Filter exceeds the 64-level nesting limit');
    };

    const parseOr = () => {
      const terms = [parseAnd()];
      while (peek()?.type === 'or') {
        consume();
        terms.push(parseAnd());
      }
      return (p) => terms.some((term) => term(p));
    };

    const parseAnd = () => {
      const terms = [parseUnary()];
      while (peek()?.type === 'and') {
        consume();
        terms.push(parseUnary());
      }
      return (p) => terms.every((term) => term(p));
    };

    const parseUnary = () => {
      if (peek()?.type === 'not') {
        consume();
        enterNested();
        let inner;
        try {
          inner = parseUnary();
        } finally {
          recursionDepth -= 1;
        }
        return (p) => !inner(p);
      }
      return parsePrimary();
    };

    const parsePrimary = () => {
      const tok = peek();
      if (!tok) throw new Error('Unexpected end of filter');

      if (tok.type === 'lparen') {
        consume();
        enterNested();
        let inner;
        try {
          inner = parseOr();
        } finally {
          recursionDepth -= 1;
        }
        if (peek()?.type !== 'rparen') {
          throw new Error('Missing closing )');
        }
        consume();
        return inner;
      }

      if (tok.type === 'word') {
        const lhs = consume();
        const next = peek();
        if (next && next.type === 'op') {
          const opTok = consume();
          const rhsTok = peek();
          if (!rhsTok || rhsTok.type !== 'word') {
            throw new Error(`Expected value after ${opTok.value}`);
          }
          consume();
          const field = lhs.value.toLowerCase();
          if (!KNOWN_FIELDS.has(field)) {
            throw new Error(`Unknown field '${lhs.value}'`);
          }
          return makeComparisonPredicate(field, opTok.value, rhsTok.value);
        }

        const fieldBare = lhs.value.toLowerCase();
        if (fieldBare === 'eperm') {
          return (p) => p.errCode === 'EPERM';
        }
        return (p) => freeTextMatch(p, fieldBare);
      }

      throw new Error('Unexpected token in filter');
    };

    const predicate = parseOr();
    if (pos < tokens.length) {
      throw new Error('Unexpected trailing tokens');
    }
    return { valid: true, predicate };
  } catch (err) {
    return {
      valid: false,
      error: err instanceof Error ? err.message : 'Invalid filter expression',
      predicate: () => true,
    };
  }
}

/**
 * Compute Wireshark-style display filter autocomplete suggestions for the current input string.
 * @param {string} expr
 * @param {Array<Record<string, any>>} packets
 * @param {number} [limit]
 */
function isCompletionIdentChar(c) {
  return c !== undefined && /[A-Za-z0-9_]/.test(c);
}

function findCompletionClauseStart(input) {
  let start = 0;
  let quote = '';
  for (let i = 0; i < input.length; i += 1) {
    const c = input[i];
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = '';
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      continue;
    }
    if (c === '(' || (c === '!' && input[i + 1] !== '=')) {
      start = i + 1;
      continue;
    }
    if ((c === '&' || c === '|') && input[i + 1] === c) {
      start = i + 2;
      i += 1;
      continue;
    }
    if (/[A-Za-z]/.test(c) && !isCompletionIdentChar(input[i - 1])) {
      let end = i + 1;
      while (isCompletionIdentChar(input[end])) end += 1;
      const word = input.slice(i, end).toLowerCase();
      if (!isCompletionIdentChar(input[end]) && ['and', 'or', 'not'].includes(word)) start = end;
      i = end - 1;
    }
  }
  return start;
}

function scanCompletionOperator(tail, start) {
  const two = tail.slice(start, start + 2);
  if (['==', '!=', '>=', '<='].includes(two)) return { op: two, end: start + 2 };
  if (tail[start] === '>' || tail[start] === '<' || tail[start] === '~') return { op: tail[start], end: start + 1 };
  if (tail.slice(start, start + 8).toLowerCase() === 'contains' && !isCompletionIdentChar(tail[start + 8])) {
    return { op: 'contains', end: start + 8 };
  }
  if (tail.slice(start, start + 7).toLowerCase() === 'matches' && !isCompletionIdentChar(tail[start + 7])) {
    return { op: 'contains', end: start + 7 };
  }
  return null;
}

function quotedValueClosed(value) {
  if (!value.startsWith('"') && !value.startsWith("'")) return true;
  const quote = value[0];
  for (let i = 1; i < value.length; i += 1) {
    if (value[i] === '\\') i += 1;
    else if (value[i] === quote) return true;
  }
  return false;
}

export function getFilterCompletions(expr, packets = [], limit = 9) {
  const input = String(expr ?? '');
  const packetList = Array.isArray(packets) ? packets : [];
  const maxItems = Number.isFinite(Number(limit)) ? Math.max(0, Math.floor(Number(limit))) : 9;
  if (maxItems === 0) return [];
  const clauseStart = findCompletionClauseStart(input);
  const tailRaw = input.slice(clauseStart);
  const tail = tailRaw.trimStart();
  const activeStart = clauseStart + tailRaw.length - tail.length;

  let fieldEnd = 0;
  while (fieldEnd < tail.length && /[a-zA-Z_]/.test(tail[fieldEnd])) fieldEnd += 1;
  const field = tail.slice(0, fieldEnd).toLowerCase();
  let operatorStart = fieldEnd;
  while (operatorStart < tail.length && /\s/.test(tail[operatorStart])) operatorStart += 1;
  const operator = fieldEnd > 0 ? scanCompletionOperator(tail, operatorStart) : null;

  if (operator) {
    const spec = FILTER_FIELD_SPECS.find((s) => s.name === field);
    if (!spec) return [];
    let valueStart = operator.end;
    while (valueStart < tail.length && /\s/.test(tail[valueStart])) valueStart += 1;
    const valueRaw = tail.slice(valueStart);
    const valueCore = valueRaw.trimEnd();
    if (valueCore && quotedValueClosed(valueCore) && valueRaw.length > valueCore.length) {
      return [
        { kind: 'logic', label: '&&', detail: 'Logical AND', insertText: '&& ', replaceStart: input.length, replaceEnd: input.length },
        { kind: 'logic', label: '||', detail: 'Logical OR', insertText: '|| ', replaceStart: input.length, replaceEnd: input.length },
      ].slice(0, maxItems);
    }
    let partialVal = valueRaw;
    if (partialVal.startsWith('"') || partialVal.startsWith("'")) partialVal = partialVal.slice(1);
    if ((partialVal.endsWith('"') || partialVal.endsWith("'")) && quotedValueClosed(valueRaw)) partialVal = partialVal.slice(0, -1);
    partialVal = partialVal.toLowerCase();
    const freq = new Map();
    for (let i = 0; i < Math.min(packetList.length, 3000); i += 1) {
      const p = packetList[i];
      let v = '';
      if (field === 'src') v = String(p.src ?? '');
      else if (field === 'dst') v = String(p.dst ?? '');
      else if (field === 'ability') v = String(p.abilityName ?? '');
      else if (field === 'source') v = resolvePacketSource(p);
      else v = String(getFieldValue(p, field));
      if (!v) continue;
      freq.set(v, (freq.get(v) ?? 0) + 1);
    }
    const candidates = new Set([
      ...Array.from(freq.entries()).sort((a, b) => b[1] - a[1]).map(([k]) => k),
      ...spec.examples,
    ]);
    const items = [];
    for (const cand of candidates) {
      if (partialVal && !cand.toLowerCase().includes(partialVal)) continue;
      const needsQuotes = /[\s/]/.test(cand) && !cand.startsWith('"');
      const count = freq.get(cand);
      items.push({
        kind: 'value',
        label: cand,
        detail: count ? `${count} frames` : `example ${field}`,
        insertText: needsQuotes ? `"${cand}"` : cand,
        replaceStart: activeStart + valueStart,
        replaceEnd: input.length,
      });
      if (items.length >= maxItems) break;
    }
    return items.slice(0, maxItems);
  }

  if (fieldEnd > 0 && operatorStart > fieldEnd && operatorStart === tail.length && KNOWN_FIELDS.has(field)) {
    const ops = NUMERIC_FIELDS.has(field) ? ['== ', '!= ', '>= ', '<= ', '> ', '< '] : ['== ', '!= ', 'contains '];
    return ops.map((opStr) => ({
      kind: 'op',
      label: opStr.trim(),
      detail: `${field} operator`,
      insertText: opStr,
      replaceStart: input.length,
      replaceEnd: input.length,
    })).slice(0, maxItems);
  }

  const partialField = tail.toLowerCase();
  const fieldItems = FILTER_FIELD_SPECS.filter((f) => !partialField || f.name.startsWith(partialField) || f.hint.toLowerCase().includes(partialField))
    .slice(0, maxItems)
    .map((f) => ({
      kind: 'field',
      label: f.name,
      detail: `${f.kind} · ${f.hint}`,
      insertText: `${f.name} == `,
      replaceStart: activeStart,
      replaceEnd: input.length,
    }));
  if (!partialField && fieldItems.length < maxItems) {
    fieldItems.unshift(
      {
        kind: 'snippet',
        label: 'err == EPERM || err == ESRCH',
        detail: 'Kernel security denials',
        insertText: 'err == EPERM || err == ESRCH',
        replaceStart: activeStart,
        replaceEnd: input.length,
      },
      {
        kind: 'snippet',
        label: 'source == wire',
        detail: 'C11 resmgr wire payloads only',
        insertText: 'source == wire',
        replaceStart: activeStart,
        replaceEnd: input.length,
      },
    );
  }
  return fieldItems.slice(0, maxItems);
}
