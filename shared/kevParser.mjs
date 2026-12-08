/**
 * Native QNX 8.0 Neutrino Kernel Trace (.kev) binary parser & traceprinter adapter.
 * Pure ESM with zero external dependencies — runs identically in Node.js and Web Browsers.
 * Layout verified directly against $QNX_TARGET/usr/include/sys/trace.h and QNX 8.0 traceprinter.
 */

const TRACE_CLASS_NAMES = {
  0: 'EMPTY',
  1: 'CONTROL',
  2: 'KER_CALL',
  3: 'INT',
  4: 'PR_TH',
  5: 'SYSTEM',
  6: 'USER',
  7: 'COMM',
  8: 'QUIP',
  9: 'SEC',
  10: 'QVM',
  11: 'PMU',
};

// From $QNX_TARGET/usr/include/sys/kercalls.h
const KERCALL_NAMES = {
  0: 'NOP',
  1: 'TRACE_EVENT',
  2: 'RING0',
  3: 'CACHE_CONTROL',
  4: 'SYS_SRANDOM',
  5: 'MSG_REGISTER_EVENT',
  6: 'MSG_SEND_PULSEPTR',
  7: 'SYS_CPUPAGE_GET',
  8: 'SYS_CPUPAGE_SET',
  9: 'MSG_PAUSE',
  10: 'MSG_CURRENT',
  11: 'MSG_SENDV',
  12: 'MSG_SENDVNC',
  13: 'MSG_ERROR',
  14: 'MSG_RECEIVEV',
  15: 'MSG_REPLYV',
  16: 'MSG_READV',
  17: 'MSG_WRITEV',
  19: 'MSG_INFO',
  20: 'MSG_SEND_PULSE',
  21: 'MSG_DELIVER_EVENT',
  24: 'MSG_RECEIVEPULSEV',
  25: 'MSG_VERIFY_EVENT',
  26: 'SIGNAL_KILL',
  27: 'SIGNAL_RETURN',
  29: 'SIGNAL_ACTION',
  30: 'SIGNAL_PROCMASK',
  31: 'SIGNAL_SUSPEND',
  32: 'SIGNAL_WAITINFO',
  33: 'SIGNAL_KILL_SIGVAL',
  35: 'CHANNEL_CREATE',
  36: 'CHANNEL_DESTROY',
  37: 'CHANNEL_CTL',
  39: 'CONNECT_ATTACH',
  40: 'CONNECT_DETACH',
  41: 'CONNECT_SERVER_INFO',
  42: 'CONNECT_CLIENT_INFO',
  43: 'CONNECT_FLAGS',
  44: 'CONNECT_DUPFD',
  46: 'THREAD_CREATE',
  47: 'THREAD_DESTROY',
  49: 'THREAD_DETACH',
  50: 'THREAD_JOIN',
  51: 'THREAD_CANCEL',
  52: 'THREAD_CTL',
  53: 'THREAD_CTLEXT',
  55: 'INTERRUPT_ATTACH',
  56: 'INTERRUPT_QUERY',
  57: 'INTERRUPT_DETACH',
  58: 'INTERRUPT_WAIT',
  59: 'INTERRUPT_MASK',
  60: 'INTERRUPT_UNMASK',
  61: 'INTERRUPT_UNBLOCK',
  62: 'INTERRUPT_CTL',
  65: 'CLOCK_TIME',
  66: 'CLOCK_ADJUST',
  67: 'CLOCK_PERIOD',
  68: 'CLOCK_ID',
  70: 'TIMER_CREATE',
  71: 'TIMER_DESTROY',
  72: 'TIMER_SETTIME',
  73: 'TIMER_INFO',
  74: 'TIMER_ALARM',
  75: 'TIMER_TIMEOUT',
  76: 'TIMER_DELEGATE',
  77: 'SYNC_RWLOCK',
  78: 'SYNC_CREATE',
  79: 'SYNC_DESTROY',
  80: 'SYNC_MUTEX_LOCK',
  81: 'SYNC_MUTEX_UNLOCK',
  82: 'SYNC_CONDVAR_WAIT',
  83: 'SYNC_CONDVAR_SIGNAL',
  84: 'SYNC_SEM_POST',
  85: 'SYNC_SEM_WAIT',
  86: 'SYNC_CTL',
  87: 'SYNC_BARRIER_WAIT',
  88: 'SCHED_GET',
  89: 'SCHED_SET',
  90: 'SCHED_YIELD',
  91: 'SCHED_INFO',
  92: 'SCHED_CTL',
  93: 'MSG_QUEUE_OPEN',
  94: 'MSG_QUEUE_SEND',
  95: 'MSG_QUEUE_RECEIVE',
  96: 'MSG_QUEUE_CLOSE',
  97: 'MSG_QUEUE_CTL',
  98: 'PIPE_OPEN',
  99: 'PIPE_CTL',
  100: 'PIPE_CLOSE',
  104: 'SYNC_TYPE_DESTROY',
  106: 'SYS_CUSTOM',
};

const COMM_NAMES = {
  0: 'SND_MESSAGE',
  1: 'SND_PULSE',
  2: 'REC_MESSAGE',
  3: 'REC_PULSE',
  4: 'SND_PULSE_EXE',
  5: 'SND_PULSE_DIS',
  6: 'SND_PULSE_DEA',
  7: 'SND_PULSE_UN',
  8: 'SND_PULSE_QUN',
  9: 'SIGNAL',
  10: 'REPLY_MESSAGE',
  11: 'MSG_ERROR',
};

const THREAD_STATE_NAMES = {
  0: 'THDEAD',
  1: 'THRUNNING',
  2: 'THREADY',
  3: 'THSTOPPED',
  4: 'THSEND',
  5: 'THRECEIVE',
  6: 'THREPLY',
  7: 'THMQ_SEND',
  8: 'THMQ_RECEIVE',
  9: 'THWAITPAGE',
  10: 'THSIGSUSPEND',
  11: 'THSIGWAITINFO',
  12: 'THNANOSLEEP',
  13: 'THMUTEX',
  14: 'THCONDVAR',
  15: 'THJOIN',
  16: 'THINTR',
  17: 'THSEM',
  18: 'THWAITCTX',
  19: 'THRWLOCK_READ',
  20: 'THRWLOCK_WRITE',
  21: 'THBARRIER',
  22: 'THPIPE',
  24: 'THCREATE',
  25: 'THDESTROY',
  26: 'THMUON_MUTEX',
  27: 'THTRACEBUFFER',
  28: 'THINTR_ATTACH_EV',
  29: 'THTIMER_DELEGATE',
  30: 'THSEND_NOTIFY',
  64: 'PROCCREATE',
  128: 'PROCDESTROY',
  192: 'PROCCREATE_NAME',
  256: 'PROCDESTROY_NAME',
  320: 'PROCTHREAD_NAME',
};

const SCHED_POLICY_NAMES = {
  1: 'FIFO',
  2: 'RR',
  3: 'OTHER',
  4: 'SPORADIC',
};

const SYSTEM_NAMES = {
  2: 'PATHMGR_OPEN',
  6: 'MMAP',
  7: 'MUNMAP',
  8: 'MAPNAME',
  12: 'SLOG',
  15: 'POWER',
  18: 'TIMER',
  21: 'MAPNAME_64',
  29: 'IST_ATTACH',
  30: 'IST_DETACH',
};

const SEC_EVENT_NAMES = {
  0: 'ABLE',
  1: 'ABLE_LOOKUP',
  2: 'PATH_ATTACH',
  3: 'QNET_CONNECT',
  4: 'PERM_LOOKUP',
  5: 'PERM_TEST',
  6: 'UNREG_EVENT',
  7: 'OPEN_EVENT',
};

// Standard QNX abilities from sys/procmgr.h
const STD_ABILITY_NAMES = {
  0: 'SPAWN_SETUID',
  1: 'SPAWN_SETGID',
  2: 'SETUID',
  3: 'SETGID',
  4: 'GETID',
  5: 'PATHSPACE',
  6: 'REBOOT',
  7: 'CPUMODE',
  8: 'RUNSTATE',
  9: 'CONFSET',
  10: 'RSRCDBMGR',
  11: 'SESSION',
  12: 'UMASK',
  13: 'EVENT',
  14: 'RLIMIT',
  20: 'MEM_LOCK',
  21: 'SPAWN',
  22: 'FORK',
  23: 'PROT_EXEC',
  24: 'WAIT',
  26: 'MSG_QUEUE',
  28: 'DUMPER',
  29: 'INTERRUPT',
  32: 'TRACE',
  33: 'PRIORITY',
  34: 'CONNECTION',
  35: 'SCHEDULE',
  36: 'SIGNAL',
  37: 'TIMER',
  39: 'MAP_FIXED',
  43: 'CHILD_NEWAPP',
  44: 'PUBLIC_CHANNEL',
  46: 'ABLE_CREATE',
  50: 'XPROCESS_QUERY',
  51: 'CHROOT',
  54: 'SRANDOM',
  58: 'CHANNEL_CONNECT',
  59: 'MAC_POLICY',
  61: 'ABLE_PRIV',
};

function isStrictPrintableCStr(bytes) {
  let nulIdx = bytes.indexOf(0);
  if (nulIdx < 0) nulIdx = bytes.length;
  if (nulIdx < 3) return '';
  for (let i = 0; i < nulIdx; i += 1) {
    const b = bytes[i];
    if (b < 0x20 || b > 0x7e) return '';
  }
  let out = '';
  for (let i = 0; i < nulIdx; i += 1) out += String.fromCharCode(bytes[i]);
  return out.trim();
}

function bytesToAsciiZ(bytes) {
  const end = bytes.indexOf(0);
  const slice = end >= 0 ? bytes.subarray(0, end) : bytes;
  let out = '';
  for (let i = 0; i < slice.length; i += 1) {
    const b = slice[i];
    if (b >= 0x20 && b <= 0x7e) {
      out += String.fromCharCode(b);
    }
  }
  return out.trim();
}

function baseName(fullPath) {
  if (!fullPath) return '';
  const clean = fullPath.trim();
  const slash = clean.lastIndexOf('/');
  return slash >= 0 ? clean.slice(slash + 1) : clean;
}

function findSubarray(haystack, needle) {
  const first = needle[0];
  outer: for (let i = 0; i <= haystack.length - needle.length; i += 1) {
    if (haystack[i] !== first) continue;
    for (let j = 1; j < needle.length; j += 1) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return i;
  }
  return -1;
}

function parseKevHeader(bytes) {
  const encoder = new TextEncoder();
  const beginMarker = encoder.encode('TRACE_HEADER_BEGIN::');
  const endMarker = encoder.encode('TRACE_HEADER_END::');
  const searchWindow = bytes.subarray(0, Math.min(bytes.length, 64 * 1024));
  const beginIdx = findSubarray(searchWindow, beginMarker);
  const endIdx = findSubarray(searchWindow, endMarker);
  if (beginIdx < 0 || endIdx < 0 || endIdx <= beginIdx) {
    throw new Error('Invalid QNX .kev file: missing TRACE_HEADER_BEGIN/END markers');
  }

  const headerEndOffset = endIdx + endMarker.length;
  const decoder = new TextDecoder('latin1');
  const rawHeader = decoder.decode(bytes.subarray(beginIdx, headerEndOffset));

  const fields = {};
  const parts = rawHeader.split('TRACE_');
  for (const part of parts) {
    const sep = part.indexOf('::');
    if (sep <= 0) continue;
    const key = part.slice(0, sep).trim();
    const val = part.slice(sep + 2).trim();
    if (key && key !== 'HEADER_BEGIN' && key !== 'HEADER_END') {
      fields[key] = val;
    }
  }

  const rawSyspageLen = Number.parseInt(fields.SYSPAGE_LEN ?? '0', 10);
  const syspageLen = Number.isFinite(rawSyspageLen) && rawSyspageLen > 0 ? rawSyspageLen : 0;
  const rawCycles = Number.parseInt(fields.CYCLES_PER_SEC ?? '1000000000', 10);
  const cyclesPerSec = BigInt(Number.isFinite(rawCycles) && rawCycles > 0 ? rawCycles : 1000000000);
  const littleEndian = (fields.LITTLE_ENDIAN ?? 'TRUE').toUpperCase() !== 'FALSE';

  const eventsOffset = headerEndOffset + syspageLen;
  if (!Number.isSafeInteger(eventsOffset) || eventsOffset > bytes.length) {
    throw new Error('Invalid QNX .kev file: events offset exceeds input length');
  }

  return {
    raw: rawHeader,
    fields,
    date: fields.DATE ?? '',
    bootDate: fields.BOOT_DATE ?? '',
    verMajor: Number.parseInt(fields.VER_MAJOR ?? '2', 10) || 2,
    verMinor: Number.parseInt(fields.VER_MINOR ?? '1', 10) || 1,
    littleEndian,
    encoding: fields.ENCODING ?? '16 byte events',
    cyclesPerSec: Number(cyclesPerSec),
    cyclesPerSecBig: cyclesPerSec,
    cpuNum: Number.parseInt(fields.CPU_NUM ?? '1', 10) || 1,
    sysname: fields.SYSNAME ?? 'QNX',
    nodename: fields.NODENAME ?? 'qnx-target',
    sysRelease: fields.SYS_RELEASE ?? '8.0.0',
    sysVersion: fields.SYS_VERSION ?? '',
    machine: fields.MACHINE ?? 'x86pc',
    kernelVersion: fields.KERNEL_VERSION ?? '2.8.0',
    syspageLen,
    fileName: fields.FILE_NAME ?? '',
    args: fields.TRACELOGGER_ARGS ?? '',
    eventsOffset,
  };
}

function formatHex32(val) {
  return `0x${(val >>> 0).toString(16).padStart(8, '0')}`;
}

function inferUidForName(procName) {
  if (!procName) return 0;
  if (procName.includes('lidar')) return 101;
  if (procName.includes('planner')) return 102;
  if (procName.includes('brake')) return 103;
  if (procName.includes('mono')) return 104;
  if (procName.includes('motor')) return 105;
  if (procName.includes('infotainment')) return 200;
  return 0;
}

function inferPrioForName(procName) {
  if (!procName) return 10;
  if (procName.includes('guardian')) return 20;
  if (procName.includes('brake')) return 18;
  if (procName.includes('motor')) return 17;
  if (procName.includes('lidar')) return 16;
  if (procName.includes('planner')) return 14;
  return 10;
}

/**
 * Parse a QNX 8.0 `.kev` binary buffer into kernel events + Wireshark-compatible QnxTracePacket list.
 *
 * @param {Uint8Array | ArrayBuffer} input
 * @param {{ maxEvents?: number; sourceFile?: string; aegisUserEvents?: boolean }} [options]
 */
export function parseKev(input, options = {}) {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  const rawMaxEvents = Number(options.maxEvents ?? 60000);
  const maxEvents = Number.isFinite(rawMaxEvents)
    ? Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.floor(rawMaxEvents)))
    : 60000;
  const header = parseKevHeader(bytes);
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const le = header.littleEndian;

  const pidNames = new Map([[1, 'procnto-smp-instr']]);
  const abilityNames = new Map(Object.entries(STD_ABILITY_NAMES).map(([k, v]) => [Number(k), v]));
  const threadPrios = new Map(); // "pid:tid" -> real recorded priority from wide-mode THREAD records
  const pidPrios = new Map(); // pid -> real recorded priority from wide-mode THREAD records

  // Per-CPU cycle clock state matching QNX traceprinter
  let baseCycles = null;
  const cpuClock = new Map(); // cpu -> { msb: bigint, lastLsb: bigint }
  const runningThread = new Map(); // cpu -> { pid: number, tid: number }

  // Combine buffer per (cpu, cls, ev) -> array of 16-byte record slices
  const combineInFlight = new Map();
  const decodedRecords = [];

  for (let off = header.eventsOffset; maxEvents > 0 && off + 16 <= bytes.length; off += 16) {
    const h = dv.getUint32(off, le);
    const d0 = dv.getUint32(off + 4, le);
    const d1 = dv.getUint32(off + 8, le);
    const d2 = dv.getUint32(off + 12, le);

    const structType = (h >>> 30) & 0x3; // 0=S, 1=CB, 2=CC, 3=CE
    const cpu = (h >>> 24) & 0x3f;
    const cls = (h >>> 10) & 0x1f;
    const ev = h & 0x3ff;

    if (cls === 0) continue; // EMPTY

    // Track 64-bit cycle timestamp
    if (cls === 1 && ev === 1) {
      // CONTROL:TIME -> d1=msb, d2=lsb (and d0=lsb)
      const msb = BigInt(d1 >>> 0);
      const lsb = BigInt((d2 || d0) >>> 0);
      cpuClock.set(cpu, { msb, lastLsb: lsb });
      if (baseCycles === null) {
        baseCycles = (msb << 32n) | lsb;
      }
    }

    const lsbNow = BigInt(d0 >>> 0);
    let clk = cpuClock.get(cpu);
    if (!clk) {
      const baseMsb = baseCycles !== null ? (baseCycles >> 32n) : 0n;
      clk = { msb: baseMsb, lastLsb: lsbNow };
      cpuClock.set(cpu, clk);
      if (baseCycles === null) baseCycles = lsbNow;
    } else if (lsbNow < clk.lastLsb && !(cls === 1 && ev === 1)) {
      clk.msb += 1n;
    }
    clk.lastLsb = lsbNow;

    const fullCycles = (clk.msb << 32n) | lsbNow;
    const deltaCycles = baseCycles !== null && fullCycles >= baseCycles ? fullCycles - baseCycles : 0n;
    const tUs = Number((deltaCycles * 10000000n) / header.cyclesPerSecBig) / 10;

    const combineKey = `${cpu}:${cls}:${ev}`;
    if (structType === 1) {
      if (!combineInFlight.has(combineKey) && combineInFlight.size >= 256) {
        const oldest = combineInFlight.keys().next().value;
        if (oldest !== undefined) combineInFlight.delete(oldest);
      }
      combineInFlight.delete(combineKey);
      combineInFlight.set(combineKey, [{ off, d0, d1, d2, tUs }]);
      continue;
    }
    if (structType === 2) {
      const arr = combineInFlight.get(combineKey);
      if (arr) {
        if (arr.length >= 64) combineInFlight.delete(combineKey);
        else arr.push({ off, d0, d1, d2, tUs });
      }
      continue;
    }

    let recEntries;
    let rawChunk;
    if (structType === 3) {
      const arr = combineInFlight.get(combineKey) ?? [];
      combineInFlight.delete(combineKey);
      if (arr.length < 64) arr.push({ off, d0, d1, d2, tUs });
      recEntries = arr;
      rawChunk = new Uint8Array(arr.length * 16);
      for (let k = 0; k < arr.length; k += 1) {
        rawChunk.set(bytes.subarray(arr[k].off, arr[k].off + 16), k * 16);
      }
    } else {
      recEntries = [{ off, d0, d1, d2, tUs }];
      rawChunk = bytes.slice(off, off + 16);
    }

    const words = [];
    const payloadBytesList = [];
    for (const item of recEntries) {
      words.push(item.d1, item.d2);
      payloadBytesList.push(bytes.subarray(item.off + 8, item.off + 16));
    }
    const payloadBytes = new Uint8Array(payloadBytesList.length * 8);
    for (let k = 0; k < payloadBytesList.length; k += 1) {
      payloadBytes.set(payloadBytesList[k], k * 8);
    }

    decodedRecords.push({
      cls,
      ev,
      cpu,
      tUs: recEntries[0].tUs,
      d1: recEntries[0].d1,
      d2: recEntries[0].d2,
      words,
      payloadBytes,
      rawBytes: rawChunk,
    });
    if (decodedRecords.length >= maxEvents) break;
  }

  // Pass 1: Two-pass PROCCREATE_NAME, SEC:ABLE_LOOKUP, and wide-mode THREAD priority pre-resolution
  // so events emitted before a late PROCCREATE_NAME resolve cleanly and generic traces never misclassify USER events.
  for (let i = 0; i < decodedRecords.length; i += 1) {
    const r = decodedRecords[i];
    if (r.cls === 4 && (r.ev === 192 || r.ev === 256)) {
      const pid = r.words[1] | 0;
      const procPath = bytesToAsciiZ(r.payloadBytes.subarray(8));
      const procName = baseName(procPath);
      if (pid > 0 && procName && (r.ev === 192 || !pidNames.has(pid))) {
        pidNames.set(pid, procName);
      }
    } else if (r.cls === 4 && r.ev < 64 && r.words.length >= 3) {
      const pid = r.words[0] | 0;
      const tid = r.words[1] | 0;
      const prio = r.words[2] >>> 0;
      if (pid > 0 && prio <= 255) {
        const tk = `${pid}:${tid}`;
        if (!threadPrios.has(tk)) threadPrios.set(tk, prio);
        if (!pidPrios.has(pid)) pidPrios.set(pid, prio);
      }
    } else if (r.cls === 9 && r.ev === 1) {
      const ableId = r.words[0] >>> 0;
      const ableName = bytesToAsciiZ(r.payloadBytes.subarray(4));
      if (ableName) abilityNames.set(ableId, ableName);
    }
  }

  const aegisUserEvents =
    typeof options.aegisUserEvents === 'boolean'
      ? options.aegisUserEvents
      : Array.from(pidNames.values()).some((n) => /^aegis-/i.test(n)) ||
        Array.from(abilityNames.values()).some((n) => /^aegis\//i.test(n)) ||
        /aegis/i.test(`${header.nodename} ${header.fileName} ${options.sourceFile ?? ''}`);

  const resolvePrio = (pid, tid, name) => {
    const tKey = `${pid}:${tid}`;
    if (threadPrios.has(tKey)) return { prio: threadPrios.get(tKey), recorded: true };
    if (pidPrios.has(pid)) return { prio: pidPrios.get(pid), recorded: true };
    return { prio: inferPrioForName(name), recorded: false };
  };

  // Pass 2: Convert raw trace records into rich Wireshark-compatible QnxTracePackets
  const packets = [];
  const classCounts = {};
  let prevUs = 0;

  for (let i = 0; i < decodedRecords.length; i += 1) {
    const r = decodedRecords[i];
    const clsName = TRACE_CLASS_NAMES[r.cls] ?? `CLASS_${r.cls}`;
    classCounts[clsName] = (classCounts[clsName] ?? 0) + 1;

    // Skip verbose buffer markers from the primary packet list while keeping running-thread state accurate
    if (r.cls === 4 && r.ev === 1) {
      // THREAD:THRUNNING
      runningThread.set(r.cpu, { pid: r.d1 | 0, tid: r.d2 | 0 });
    }

    if (r.cls === 4 && (r.ev === 192 || r.ev === 256)) {
      const pid = r.words[1] | 0;
      const procPath = bytesToAsciiZ(r.payloadBytes.subarray(8));
      const procName = baseName(procPath) || `pid:${pid}`;
      if (r.ev === 192 && pid > 0 && procName) {
        pidNames.set(pid, procName);
      }
    }
    if (r.cls === 9 && r.ev === 1) {
      const ableId = r.words[0] >>> 0;
      const ableName = bytesToAsciiZ(r.payloadBytes.subarray(4));
      if (ableName) abilityNames.set(ableId, ableName);
    }

    // Filter ultra-noisy CONTROL:BUFFER_END from main table unless nothing else exists
    if (r.cls === 1 && (r.ev === 4 || r.ev === 2)) {
      continue;
    }

    const curRun = runningThread.get(r.cpu) ?? { pid: 0, tid: 1 };
    const curName = pidNames.get(curRun.pid) ?? (curRun.pid > 0 ? `pid:${curRun.pid}` : 'kernel');

    let proto = clsName;
    let severity = 'nominal';
    let src = curName;
    let srcPid = curRun.pid;
    let threadId = curRun.tid || 1;
    let srcUid = inferUidForName(src);
    const initPrio = resolvePrio(srcPid, threadId, src);
    let srcPrio = initPrio.prio;
    let recordedPriority = initPrio.recorded ? initPrio.prio : undefined;
    let dst = 'procnto-8.0';
    let dstPid = 1;
    let op = `${clsName}:${r.ev}`;
    let errCode = 'EOK';
    let sigNum = 0;
    let abilityName = 'qnx/kernel';
    let abilityMask = 'KEV';
    let info = '';
    const extraFields = [];

    if (r.cls === 1) {
      proto = 'SYSTEM';
      src = 'tracelogger';
      srcPid = 0;
      dst = 'kernel';
      op = r.ev === 1 ? 'CONTROL:TIME' : r.ev === 8 ? 'CONTROL:DROPPED' : `CONTROL:${r.ev}`;
      if (r.ev === 8) severity = 'warn';
      info = `CPU${r.cpu} time_msb=${formatHex32(r.d1)} time_lsb=${formatHex32(r.d2)}`;
    } else if (r.cls === 2) {
      const isExit = (r.ev & 0x80) !== 0;
      const kerCode = r.ev & 0x7f;
      const kName = KERCALL_NAMES[kerCode] ?? `KER_${kerCode}`;
      proto = kerCode === 26 || kerCode === 33 ? 'SIGNAL' : 'KER_CALL';
      op = `${isExit ? 'KER_EXIT' : 'KER_CALL'}:${kName}/${kerCode}`;
      if ((kerCode === 26 || kerCode === 33) && !isExit) {
        const targetPid = r.d1 | 0;
        const signo = r.d2 | 0;
        sigNum = signo;
        dstPid = targetPid;
        dst = pidNames.get(targetPid) ?? `pid:${targetPid}`;
        severity = signo === 9 || signo === 11 ? 'crit' : 'warn';
        errCode = signo === 9 ? 'SIGKILL' : signo === 11 ? 'SIGSEGV' : signo === 10 ? 'SIGUSR1' : signo === 12 ? 'SIGUSR2' : `SIG${signo}`;
        op = `SignalKill(pid=${targetPid}, sig=${signo})`;
        info = `Deliver signal ${signo} (${errCode}) to ${dst} (pid=${targetPid})`;
      } else if ((kerCode === 26 || kerCode === 33) && isExit) {
        const rc = r.d1 | 0;
        info = `KER_EXIT:${kName}/${kerCode} ret_val=${rc}`;
      } else if ((kerCode === 11 || kerCode === 12) && !isExit) {
        proto = 'RESMGR';
        info = `${op} coid=${formatHex32(r.d1)} msg0=${formatHex32(r.d2)}`;
      } else if (kerCode === 13 && !isExit) {
        proto = 'RESMGR';
        severity = r.d2 === 1 ? 'crit' : 'warn';
        errCode = r.d2 === 1 ? 'EPERM' : `ERR_${r.d2}`;
        info = `MsgError rcvid=${formatHex32(r.d1)} errno=${r.d2} (${errCode})`;
      } else if ((kerCode === 14 || kerCode === 15) && !isExit) {
        proto = 'RESMGR';
        info = `${op} rcvid/coid=${formatHex32(r.d1)} arg=${formatHex32(r.d2)}`;
      } else if (kerCode === 42 && !isExit) {
        proto = 'ABILITY';
        info = `${op} scoid=${formatHex32(r.d1)}`;
      } else {
        info = isExit
          ? `${op} ret_val=${formatHex32(r.d1)}`
          : `${op} d1=${formatHex32(r.d1)} d2=${formatHex32(r.d2)}`;
      }
      extraFields.push(
        { name: 'syscall', cType: 'uint32_t', value: `${kName} (${kerCode}) ${isExit ? 'EXIT' : 'ENTER'}`, offset: 0, length: 4 },
        { name: 'arg0 / ret_val', cType: 'uint32_t', value: formatHex32(r.d1), offset: 8, length: 4 },
        { name: 'arg1', cType: 'uint32_t', value: formatHex32(r.d2), offset: 12, length: 4 },
      );
    } else if (r.cls === 3) {
      proto = 'SYSTEM';
      src = 'irq';
      dst = 'kernel';
      op = `INT:IRQ_${r.ev}`;
      info = `Hardware interrupt vector=${r.ev} level=${r.d1} handler=${formatHex32(r.d2)}`;
      extraFields.push(
        { name: 'irq', cType: 'uint32_t', value: String(r.ev), offset: 0, length: 4 },
        { name: 'level', cType: 'uint32_t', value: String(r.d1), offset: 8, length: 4 },
        { name: 'handler', cType: 'uint32_t', value: formatHex32(r.d2), offset: 12, length: 4 },
      );
    } else if (r.cls === 4) {
      const sub = THREAD_STATE_NAMES[r.ev] ?? `TH_${r.ev}`;
      if (r.ev === 192 || r.ev === 256) {
        proto = 'PROCMGR';
        const ppid = r.words[0] | 0;
        const pid = r.words[1] | 0;
        const name = baseName(bytesToAsciiZ(r.payloadBytes.subarray(8))) || pidNames.get(pid) || `pid:${pid}`;
        src = pidNames.get(ppid) ?? `pid:${ppid}`;
        srcPid = ppid;
        dst = name;
        dstPid = pid;
        op = r.ev === 192 ? `PROCCREATE ${name}` : `PROCDESTROY ${name}`;
        severity = r.ev === 256 ? 'warn' : 'nominal';
        info = `${sub} ppid=${ppid} pid=${pid} path=${bytesToAsciiZ(r.payloadBytes.subarray(8))}`;
      } else if (r.ev === 64 || r.ev === 128) {
        proto = 'PROCMGR';
        const ppid = r.d1 | 0;
        const pid = r.d2 | 0;
        srcPid = ppid;
        src = pidNames.get(ppid) ?? `pid:${ppid}`;
        dstPid = pid;
        dst = pidNames.get(pid) ?? `pid:${pid}`;
        op = sub;
        severity = r.ev === 128 ? 'crit' : 'nominal';
        errCode = r.ev === 128 ? 'PROCDESTROY' : 'EOK';
        info = `${sub} ppid=${ppid} -> pid=${pid} (${dst})`;
      } else if (r.ev === 320) {
        proto = 'THREAD';
        const pid = r.words[0] | 0;
        const tid = r.words[1] | 0;
        const tname = bytesToAsciiZ(r.payloadBytes.subarray(8));
        srcPid = pid;
        threadId = tid;
        src = pidNames.get(pid) ?? `pid:${pid}`;
        const pRes = resolvePrio(pid, tid, src);
        srcPrio = pRes.prio;
        recordedPriority = pRes.recorded ? pRes.prio : undefined;
        op = `THREAD_NAME (${tname || `tid ${tid}`})`;
        info = `pid=${pid} (${src}) tid=${tid} name=${tname}`;
      } else {
        proto = 'SCHED';
        const pid = r.d1 | 0;
        const tid = r.d2 | 0;
        srcPid = pid;
        threadId = tid;
        src = pidNames.get(pid) ?? `pid:${pid}`;
        srcUid = inferUidForName(src);
        let policyLabel = '';
        if (r.words.length >= 3) {
          const widePrio = r.words[2] >>> 0;
          const widePolicy = r.words.length >= 4 ? (r.words[3] >>> 0) : 0;
          if (widePrio <= 255) {
            srcPrio = widePrio;
            recordedPriority = widePrio;
            if (pid > 0) {
              threadPrios.set(`${pid}:${tid}`, widePrio);
              pidPrios.set(pid, widePrio);
            }
          } else {
            const pRes = resolvePrio(pid, tid, src);
            srcPrio = pRes.prio;
            recordedPriority = pRes.recorded ? pRes.prio : undefined;
          }
          if (widePolicy > 0) {
            policyLabel = SCHED_POLICY_NAMES[widePolicy] ?? `POL_${widePolicy}`;
          }
          extraFields.push(
            { name: 'pid', cType: 'pid_t', value: String(pid), offset: 8, length: 4 },
            { name: 'tid', cType: 'pthread_t', value: String(tid), offset: 12, length: 4 },
            { name: 'priority', cType: 'uint32_t', value: String(srcPrio), offset: 24, length: 4 },
            ...(widePolicy > 0
              ? [{ name: 'policy', cType: 'uint32_t', value: `${policyLabel} (${widePolicy})`, offset: 28, length: 4 }]
              : []),
          );
        } else {
          const pRes = resolvePrio(pid, tid, src);
          srcPrio = pRes.prio;
          recordedPriority = pRes.recorded ? pRes.prio : undefined;
        }
        op = `THREAD:${sub}`;
        info =
          recordedPriority !== undefined
            ? `${src} (pid=${pid}, tid=${tid}, prio=${srcPrio}${policyLabel ? `, policy=${policyLabel}` : ''}) -> ${sub}`
            : `${src} (pid=${pid}, tid=${tid}) -> ${sub}`;
      }
    } else if (r.cls === 5) {
      proto = 'SYSTEM';
      const sub = SYSTEM_NAMES[r.ev] ?? `SYS_${r.ev}`;
      if (r.ev === 2 && r.words.length >= 4) {
        const pid = r.words[0] | 0;
        const tid = r.words[1] | 0;
        const path = bytesToAsciiZ(r.payloadBytes.subarray(8));
        srcPid = pid;
        src = pidNames.get(pid) ?? `pid:${pid}`;
        dst = path || 'pathmgr';
        op = `PATHMGR_OPEN ${path}`;
        info = `${src} pid=${pid} tid=${tid} open("${path}")`;
      } else {
        op = `SYSTEM:${sub}`;
        info = `${op} d1=${formatHex32(r.d1)} d2=${formatHex32(r.d2)}`;
      }
    } else if (r.cls === 6) {
      proto = 'USER';
      const userId = r.ev;
      op = `USER_EVENT_${userId}`;
      const ascii = r.payloadBytes.length > 8 ? isStrictPrintableCStr(r.payloadBytes.subarray(8)) : '';
      if (aegisUserEvents && (userId === 1 || userId === 10)) {
        proto = 'ABILITY';
        severity = 'crit';
        errCode = 'EPERM';
        op = 'AEGIS_TRACE_EV_EPERM';
        info = `trace_logi(EPERM): denied uid=${r.d1 >>> 0} pid=${r.d2 | 0}`;
      } else if (aegisUserEvents && (userId === 2 || userId === 11)) {
        proto = 'PULSE';
        severity = 'warn';
        op = 'AEGIS_TRACE_EV_WATCHDOG';
        info = `trace_logi(WATCHDOG): 35ms timer expired tick=${r.d1 >>> 0}`;
      } else if (aegisUserEvents && userId === 3) {
        proto = 'PROCMGR';
        severity = 'warn';
        op = 'AEGIS_TRACE_EV_RESPAWN';
        info = `trace_logi(RESPAWN): idx=${r.d1 >>> 0} new_pid=${r.d2 | 0}`;
      } else if (aegisUserEvents && (userId === 4 || userId === 12)) {
        proto = 'RESMGR';
        severity = 'allow';
        op = 'AEGIS_TRACE_EV_TORQUE_CUT';
        info = `trace_logi(TORQUE_CUT): tick=${r.d1 >>> 0} caller_pid=${r.d2 | 0}`;
      } else if (aegisUserEvents && userId === 13) {
        proto = 'RESMGR';
        severity = 'allow';
        op = 'AEGIS_TRACE_EV_CMD_OK';
        info = `trace_logi(CMD_OK): authorized command tick=${r.d1 >>> 0}`;
      } else if (aegisUserEvents && userId === 14) {
        proto = 'SEC';
        severity = 'allow';
        op = 'AEGIS_SHM_HANDLE_GRANT';
        info = `shm_create_handle scoped 180-ray point cloud to pid=${r.d1 >>> 0} tick=${r.d2 >>> 0}`;
      } else if (aegisUserEvents && userId === 15) {
        const d2 = r.d2 >>> 0;
        proto = 'SEC';
        severity = 'crit';
        errCode = d2 === 1 ? 'EPERM' : d2 === 3 ? 'ESRCH' : `ERR_${d2}`;
        op = 'AEGIS_SHM_HIJACK_DENIED';
        info = `Kernel rejected unauthorized shm_open_handle() from ${d2 === 1 ? 'pid' : 'uid'}=${r.d1 >>> 0} errno=${d2} (${errCode})`;
      } else if (aegisUserEvents && userId === 16) {
        proto = 'SCHED';
        severity = 'allow';
        op = 'AEGIS_SCHED_SPORADIC_ARMED';
        info = `SCHED_SPORADIC armed on pid=${r.d1 >>> 0} (budget=${r.d2 >>> 0}ms/50ms, hi=10 -> lo=2)`;
      } else if (aegisUserEvents && userId === 17) {
        proto = 'USER';
        severity = 'nominal';
        op = 'AEGIS_WIRE_TAP_CORR';
        info = `Wire-tap correlation marker tick=${r.d1 >>> 0} corr_id=${r.d2 >>> 0}`;
      } else {
        info = ascii ? `TraceEvent(${userId}): ${ascii}` : `TraceEvent(${userId}) d1=${formatHex32(r.d1)} d2=${formatHex32(r.d2)}`;
      }
    } else if (r.cls === 7) {
      const cname = COMM_NAMES[r.ev] ?? `COMM_${r.ev}`;
      proto = cname.includes('PULSE') ? 'PULSE' : cname === 'SIGNAL' ? 'SIGNAL' : 'COMM';
      op = `COMM:${cname}`;
      if (cname === 'SIGNAL') {
        sigNum = r.d1 | 0;
        severity = sigNum === 9 || sigNum === 11 ? 'crit' : 'warn';
        errCode = sigNum === 9 ? 'SIGKILL' : sigNum === 11 ? 'SIGSEGV' : `SIG${sigNum}`;
        info = `si_signo=${r.d1} si_code=${r.d2}`;
      } else if (cname === 'MSG_ERROR') {
        const pid = r.d2 | 0;
        dstPid = pid;
        dst = pidNames.get(pid) ?? `pid:${pid}`;
        severity = 'warn';
        info = `COMM:MSG_ERROR tid=${r.d1} pid=${pid} (${dst})`;
      } else if (cname === 'REPLY_MESSAGE') {
        const pid = r.d2 | 0;
        dstPid = pid;
        dst = pidNames.get(pid) ?? `pid:${pid}`;
        info = `REPLY_MESSAGE tid=${r.d1} pid=${pid} (${dst})`;
      } else if (cname.includes('PULSE')) {
        const pid = r.d2 | 0;
        dstPid = pid;
        dst = pidNames.get(pid) ?? `pid:${pid}`;
        info = `${cname} scoid=${formatHex32(r.d1)} pid=${pid} (${dst})`;
      } else {
        const pid = r.d2 | 0;
        dstPid = pid;
        dst = pidNames.get(pid) ?? `pid:${pid}`;
        info = `${cname} rcvid=${formatHex32(r.d1)} pid=${pid} (${dst})`;
      }
    } else if (r.cls === 9) {
      proto = 'ABILITY';
      const sname = SEC_EVENT_NAMES[r.ev] ?? `SEC_${r.ev}`;
      if (r.ev === 0 && r.words.length >= 4) {
        const pid = r.words[0] | 0;
        const ableId = r.words[1] >>> 0;
        const ableFlags = r.words[2] >>> 0;
        const abLabel = abilityNames.get(ableId) ?? `able#${ableId}`;
        srcPid = pid;
        src = pidNames.get(pid) ?? `pid:${pid}`;
        srcUid = inferUidForName(src);
        dst = 'procmgr (secpol)';
        abilityName = abLabel;
        const isAllow = (ableFlags & 1) !== 0;
        const isRoot = (ableFlags & 2) !== 0;
        abilityMask = isAllow ? (isRoot ? 'ALLOW_ROOT' : 'ALLOW') : 'DENY';
        errCode = isAllow ? 'EOK' : 'EPERM';
        severity = isAllow ? 'nominal' : 'warn';
        op = `SEC:ABLE (${abLabel})`;
        info = `pid=${pid} (${src}) ability=${abLabel} (${ableId}) ${isAllow ? 'ALLOW' : 'DENY'} ${isRoot ? 'as root' : 'as non-root'}`;
      } else if (r.ev === 1) {
        const ableId = r.words[0] >>> 0;
        const name = bytesToAsciiZ(r.payloadBytes.subarray(4)) || `able#${ableId}`;
        abilityName = name;
        op = `SEC:ABLE_LOOKUP ${name}`;
        info = `Registered/lookup ability "${name}" -> id=${ableId}`;
      } else if (r.ev === 2 && r.words.length >= 6) {
        const pid = r.words[0] | 0;
        const status = r.words[4] | 0;
        const path = bytesToAsciiZ(r.payloadBytes.subarray(20));
        srcPid = pid;
        src = pidNames.get(pid) ?? `pid:${pid}`;
        dst = path || 'pathmgr';
        op = `SEC:PATH_ATTACH ${path}`;
        errCode = status === 0 ? 'EOK' : `ERR_${status}`;
        severity = status === 0 ? 'allow' : 'crit';
        info = `${src} pid=${pid} attached ${path} status=${errCode}`;
      } else {
        op = `SEC:${sname}`;
        info = `${op} d1=${formatHex32(r.d1)} d2=${formatHex32(r.d2)}`;
      }
    }

    const deltaUs = i === 0 ? 0 : Math.max(0, r.tUs - prevUs);
    prevUs = r.tUs;
    const tSec = Number((r.tUs / 1_000_000).toFixed(6));

    const headerFields = [
      { name: 'traceevent_header', cType: 'uint32_t', value: `${formatHex32(new DataView(r.rawBytes.buffer, r.rawBytes.byteOffset).getUint32(0, le))} (CPU ${r.cpu})`, offset: 0, length: 4 },
      { name: 'cycle_lsb (d0)', cType: 'uint32_t', value: `${formatHex32(new DataView(r.rawBytes.buffer, r.rawBytes.byteOffset).getUint32(4, le))} (${r.tUs.toFixed(1)} us)`, offset: 4, length: 4 },
      { name: 'data[1]', cType: 'uint32_t', value: formatHex32(r.d1), offset: 8, length: 4 },
      { name: 'data[2]', cType: 'uint32_t', value: formatHex32(r.d2), offset: 12, length: 4 },
    ];

    const tickNum = 16 + Math.max(0, Math.min(20, Math.floor(r.tUs / 50000)));
    packets.push({
      no: packets.length + 1,
      frameIndex: Math.max(0, tickNum - 1),
      tick: tickNum,
      tSec,
      tUs: Number(r.tUs.toFixed(3)),
      deltaUs: Number(deltaUs.toFixed(3)),
      arch: src.includes('mono') ? 'mono' : 'qnx',
      proto,
      severity,
      src,
      srcPid,
      srcUid,
      srcPrio,
      threadId,
      ...(recordedPriority !== undefined ? { recordedPriority } : {}),
      dst,
      dstPid,
      op,
      errCode,
      sigNum,
      abilityName,
      abilityMask,
      len: r.rawBytes.length,
      info,
      rawBytes: r.rawBytes,
      abiLabel: `QNX 8.0 .kev (${TRACE_CLASS_NAMES[r.cls] ?? 'EVENT'} · ${r.rawBytes.length}B)`,
      kevClass: r.cls,
      kevEvent: r.ev,
      cpu: r.cpu,
      dcmd: 0,
      defaultSlice: { offset: 8, length: Math.min(8, r.rawBytes.length - 8), name: 'data_words' },
      layers: [
        {
          id: 'kev-meta',
          title: `QNX 8.0 Kernel Trace Event (${TRACE_CLASS_NAMES[r.cls] ?? r.cls})`,
          badge: `${r.tUs.toFixed(1)} us`,
          defaultOpen: true,
          fields: [...headerFields, ...extraFields],
        },
      ],
    });
  }

  return {
    header,
    packets,
    processMap: Array.from(pidNames.entries()).map(([pid, name]) => ({ pid, name })),
    abilityMap: Array.from(abilityNames.entries()).map(([id, name]) => ({ id, name })),
    summary: {
      sourceFile: options.sourceFile ?? header.fileName ?? 'trace.kev',
      rawRecordCount: decodedRecords.length,
      packetCount: packets.length,
      processCount: pidNames.size,
      classCounts,
    },
  };
}

/**
 * Parse text lines emitted by QNX `traceprinter` into lightweight event summaries for cross-checking.
 * @param {string} text
 */
export function parseTraceprinterOutput(text) {
  const lines = text.split(/\r?\n/);
  const headerFields = {};
  const events = [];
  for (const raw of lines) {
    const hm = raw.match(/^\s*TRACE_([A-Z0-9_]+)::\s*(.*)$/);
    if (hm) {
      headerFields[hm[1]] = hm[2].trim();
      continue;
    }
    const em = raw.match(/^t:([0-9.]+)us\s+CPU:(\d+)\s+([A-Z0-9_]+):([A-Z0-9_\/]+)\s*(.*)$/);
    if (em) {
      const parts = em[1].split('.');
      let usClean = 0;
      if (parts.length === 3) {
        usClean = Number(parts[0]) * 1_000_000 + Number(parts[1]) * 1_000 + Number(parts[2]);
      } else if (parts.length === 2) {
        usClean = Number(parts[0]) * 1_000 + Number(parts[1]);
      } else {
        usClean = Number(em[1]);
      }
      events.push({
        tUs: Number.isFinite(usClean) ? usClean : 0,
        cpu: Number(em[2]),
        className: em[3],
        eventName: em[4],
        detail: em[5].trim(),
      });
    }
  }
  return { headerFields, events };
}
