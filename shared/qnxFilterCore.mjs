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
  { id: 'mono', label: 'Monolithic', expr: 'arch == mono', tone: 'crit' },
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
    if (ch === '=' || ch === '&' || ch === '|') {
      throw new Error(`Incomplete operator '${ch}' — use ==, !=, &&, or ||`);
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      i += 1;
      let val = '';
      while (i < n && input[i] !== quote) {
        val += input[i];
        i += 1;
      }
      if (i >= n) throw new Error('Unterminated string literal');
      i += 1;
      tokens.push({ type: 'word', value: val });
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
    if (lower === 'and') tokens.push({ type: 'and' });
    else if (lower === 'or') tokens.push({ type: 'or' });
    else if (lower === 'not') tokens.push({ type: 'not' });
    else if (lower === 'contains' || lower === 'matches') tokens.push({ type: 'op', value: 'contains' });
    else tokens.push({ type: 'word', value: word });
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
      return `${pkt.src ?? ''} ${pkt.srcPid ?? ''}`;
    case 'dst':
      return `${pkt.dst ?? ''} ${pkt.dstPid ?? ''}`;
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

  if (NUMERIC_FIELDS.has(field) && (Number.isNaN(rhsNum) || rhsRaw.trim() === '')) {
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

  const lhsLower = String(raw).toLowerCase();
  if (op === '==') {
    if (rhsLower === '') return lhsLower === '';
    if (field === 'src' || field === 'dst') {
      return lhsLower === rhsLower || lhsLower.includes(rhsLower);
    }
    return lhsLower === rhsLower;
  }
  if (op === '!=') {
    if (rhsLower === '') return lhsLower !== '';
    if (field === 'src' || field === 'dst') {
      return !lhsLower.includes(rhsLower);
    }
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
    String(pkt.srcPid ?? '').includes(needleLower) ||
    String(pkt.srcUid ?? '').includes(needleLower) ||
    String(pkt.dstPid ?? '').includes(needleLower) ||
    `t${pkt.tick}`.includes(needleLower)
  );
}

/**
 * Compile a Wireshark-style display filter expression into a predicate.
 * @param {string} expr
 */
export function compileDisplayFilter(expr) {
  const trimmed = (expr ?? '').trim();
  if (!trimmed) {
    return { valid: true, predicate: () => true };
  }

  try {
    const tokens = tokenize(trimmed);
    if (tokens.length === 0) return { valid: true, predicate: () => true };

    let pos = 0;
    const peek = () => tokens[pos];
    const consume = () => tokens[pos++];

    const parseOr = () => {
      let left = parseAnd();
      while (peek()?.type === 'or') {
        consume();
        const right = parseAnd();
        const prevLeft = left;
        left = (p) => prevLeft(p) || right(p);
      }
      return left;
    };

    const parseAnd = () => {
      let left = parseUnary();
      while (peek()?.type === 'and') {
        consume();
        const right = parseUnary();
        const prevLeft = left;
        left = (p) => prevLeft(p) && right(p);
      }
      return left;
    };

    const parseUnary = () => {
      if (peek()?.type === 'not') {
        consume();
        const inner = parseUnary();
        return (p) => !inner(p);
      }
      return parsePrimary();
    };

    const parsePrimary = () => {
      const tok = peek();
      if (!tok) throw new Error('Unexpected end of filter');

      if (tok.type === 'lparen') {
        consume();
        const inner = parseOr();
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
export function getFilterCompletions(expr, packets = [], limit = 9) {
  const input = expr ?? '';
  // Extract the trailing clause after the last logical combinator
  const clauseMatch = input.match(/(?:^|(?:\&\&|\|\||!|\(|\band\b|\bor\b|\bnot\b)\s*)([^()&|!]*)$/i);
  const tailRaw = clauseMatch ? clauseMatch[1] : input;
  const clauseStart = input.length - tailRaw.length;
  const tail = tailRaw.trimStart();
  const leadSpaces = tailRaw.length - tail.length;
  const activeStart = clauseStart + leadSpaces;

  // 1. Completing "field op value_prefix"
  const valMatch = tail.match(/^([a-zA-Z_]+)\s*(==|!=|>=|<=|>|<|contains|~)\s*("[^"]*"?|'[^']*'?|[^\s]*)$/);
  if (valMatch) {
    const field = valMatch[1].toLowerCase();
    const partialVal = valMatch[3].replace(/^["']|["']$/g, '').toLowerCase();
    const spec = FILTER_FIELD_SPECS.find((s) => s.name === field);
    if (!spec) return [];

    const valStart = activeStart + tail.length - valMatch[3].length;
    const freq = new Map();
    for (let i = 0; i < Math.min(packets.length, 3000); i += 1) {
      const p = packets[i];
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
      ...Array.from(freq.entries())
        .sort((a, b) => b[1] - a[1])
        .map(([k]) => k),
      ...spec.examples,
    ]);

    const items = [];
    for (const cand of candidates) {
      if (partialVal && !cand.toLowerCase().includes(partialVal)) continue;
      const needsQuotes = /[\s/]/.test(cand) && !cand.startsWith('"');
      const insertText = needsQuotes ? `"${cand}"` : cand;
      const count = freq.get(cand);
      items.push({
        kind: 'value',
        label: cand,
        detail: count ? `${count} frames` : `example ${field}`,
        insertText,
        replaceStart: valStart,
        replaceEnd: input.length,
      });
      if (items.length >= limit) break;
    }
    return items;
  }

  // 2. Completing operator right after known field name ("err " or "tick")
  const opMatch = tail.match(/^([a-zA-Z_]+)\s+$/);
  if (opMatch && KNOWN_FIELDS.has(opMatch[1].toLowerCase())) {
    const field = opMatch[1].toLowerCase();
    const isNum = NUMERIC_FIELDS.has(field);
    const ops = isNum ? ['== ', '!= ', '>= ', '<= ', '> ', '< '] : ['== ', '!= ', 'contains '];
    return ops.map((opStr) => ({
      kind: 'op',
      label: opStr.trim(),
      detail: `${field} operator`,
      insertText: opStr,
      replaceStart: input.length,
      replaceEnd: input.length,
    }));
  }

  // 3. Completing full clause end ("err == EPERM " -> suggest combinators)
  const doneClause = tail.match(/^([a-zA-Z_]+)\s*(==|!=|>=|<=|>|<|contains|~)\s*(?:"[^"]*"|\S+)\s+$/);
  if (doneClause) {
    return [
      { kind: 'logic', label: '&&', detail: 'Logical AND', insertText: '&& ', replaceStart: input.length, replaceEnd: input.length },
      { kind: 'logic', label: '||', detail: 'Logical OR', insertText: '|| ', replaceStart: input.length, replaceEnd: input.length },
    ];
  }

  // 4. Completing field names (empty or partial word)
  const partialField = tail.toLowerCase();
  const fieldItems = FILTER_FIELD_SPECS.filter((f) => !partialField || f.name.startsWith(partialField) || f.hint.toLowerCase().includes(partialField))
    .slice(0, limit)
    .map((f) => ({
      kind: 'field',
      label: f.name,
      detail: `${f.kind} · ${f.hint}`,
      insertText: `${f.name} == `,
      replaceStart: activeStart,
      replaceEnd: input.length,
    }));

  if (!partialField && fieldItems.length < limit) {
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

  return fieldItems.slice(0, limit);
}
