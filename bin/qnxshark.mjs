#!/usr/bin/env node
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseKev } from '../shared/kevParser.mjs';
import { decodePcapng, encodePcapng } from '../shared/pcapngCodec.mjs';
import { compileDisplayFilter } from '../shared/qnxFilterCore.mjs';
import { analyzeQnxTrace } from '../shared/aiForensics.mjs';
import { QconnClient, QnxTargetConnector } from '../server/qnxConnector.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const VERSION = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version;

class CliUsageError extends Error {}

function printHelp() {
  console.log(`qnxshark — Standalone QNX 8.0 Microkernel & IPC Packet Dissector CLI

Usage:
  qnxshark inspect <file.kev|file.pcapng> [--filter "<expr>"] [--limit N] [--max-events N] [--json]
  qnxshark convert <in.kev|in.pcapng> <out.pcapng|-> [--filter "<expr>"] [--max-events N]
  qnxshark attach <host[:port]> [--mode tcp_guardian|qconn|ssh] [--seconds N] [--out <file.pcapng>] [--filter "<expr>"] [--user root] [--json]
  qnxshark diagnose <file.kev|file.pcapng> [--max-events N] [--json]
  qnxshark --version

Use '-' as the input file to read from stdin, and '--' to end option parsing.

Examples:
  qnxshark inspect captures/chaos_storm.kev --filter "err == EPERM || err == ESRCH"
  qnxshark convert captures/chaos_storm.kev /tmp/chaos.pcapng
  qnxshark diagnose captures/chaos_storm.kev --json
  qnxshark attach 127.0.0.1:9101 --mode tcp_guardian --seconds 2 --out live.pcapng
`);
}

function parseCliArgs(argv) {
  const positionals = [];
  const flags = {};
  const valueFlags = new Set(['filter', 'limit', 'max-events', 'mode', 'seconds', 'out', 'port', 'user']);
  const boolFlags = new Set(['help', 'json', 'stdout', 'version']);
  let endOfOptions = false;
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (endOfOptions || a === '-' || !a.startsWith('-')) {
      positionals.push(a);
      continue;
    }
    if (a === '--') {
      endOfOptions = true;
    } else if (a === '--help' || a === '-h') {
      flags.help = true;
    } else if (a === '--version' || a === '-v') {
      flags.version = true;
    } else if (a.startsWith('--')) {
      const eqIdx = a.indexOf('=');
      if (eqIdx > 2) {
        const k = a.slice(2, eqIdx);
        const v = a.slice(eqIdx + 1);
        if (!valueFlags.has(k)) throw new CliUsageError(`Unknown flag '--${k}'. Run with --help for usage.`);
        flags[k] = v;
        continue;
      }
      const k = a.slice(2);
      if (boolFlags.has(k)) flags[k] = true;
      else if (valueFlags.has(k)) {
        if (i + 1 >= argv.length) throw new CliUsageError(`Flag '--${k}' requires a value.`);
        flags[k] = argv[++i];
      } else {
        throw new CliUsageError(`Unknown flag '--${k}'. Run with --help for usage.`);
      }
    } else {
      throw new CliUsageError(`Unknown short option '${a}'. Run with --help for usage.`);
    }
  }
  return { positionals, flags };
}

function parseNonNegIntFlag(val, name, fallback) {
  if (val === undefined) return fallback;
  if (typeof val !== 'string' || !/^\d+$/.test(val.trim())) {
    throw new CliUsageError(`Invalid --${name} value '${val}': expected a non-negative integer.`);
  }
  const n = Number(val);
  if (!Number.isSafeInteger(n)) {
    throw new CliUsageError(`Invalid --${name} value '${val}': expected a non-negative integer.`);
  }
  return n;
}

function parsePortValue(raw) {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw.trim())) {
    throw new CliUsageError(`Invalid port '${raw}': expected 1..65535.`);
  }
  const port = Number(raw.trim());
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) {
    throw new CliUsageError(`Invalid port '${raw}': expected 1..65535.`);
  }
  return port;
}

function sourceLabel(filePath) {
  return filePath === '-' ? 'stdin' : path.basename(filePath);
}

function loadTracePackets(filePath, maxEvents = 500000) {
  const stdin = filePath === '-';
  if (!filePath || (!stdin && !fs.existsSync(filePath))) {
    throw new Error(`Trace file not found: ${filePath || '(empty)'}`);
  }
  const buf = stdin ? fs.readFileSync(0) : fs.readFileSync(filePath);
  const ext = stdin ? '' : path.extname(filePath).toLowerCase();
  const sourceFile = stdin ? 'stdin' : sourceLabel(filePath);
  const head = buf.subarray(0, 64 * 1024).toString('latin1');
  const hasPcapngMagic = buf.length >= 4 && buf.readUInt32LE(0) === 0x0a0d0d0a;
  if (!hasPcapngMagic && (head.includes('TRACE_HEADER_BEGIN::') || ext === '.kev')) {
    const parsed = parseKev(buf, { sourceFile, maxEvents });
    return { kind: 'kev', header: parsed.header, packets: parsed.packets, summary: parsed.summary };
  }
  const decoded = decodePcapng(buf, { maxPackets: maxEvents });
  return {
    kind: 'pcapng',
    header: { sysname: 'QNX', sysRelease: '8.0.0', machine: 'x86_64' },
    packets: decoded.packets,
    summary: { sourceFile, packetCount: decoded.packets.length, interfaces: decoded.interfaces },
  };
}

function filterPackets(packets, filterExpr) {
  if (!filterExpr) return packets;
  const compiled = compileDisplayFilter(filterExpr);
  if (!compiled.valid) {
    throw new CliUsageError(`Invalid display filter '${filterExpr}': ${compiled.error}`);
  }
  return packets.filter(compiled.predicate);
}

async function writeStdout(buffer) {
  await new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    process.stdout.once('error', onError);
    process.stdout.write(buffer, (err) => {
      process.stdout.off('error', onError);
      if (err) reject(err);
      else resolve();
    });
  });
}

function runDiagnoseReport(filePath, loaded) {
  const base = sourceLabel(filePath);
  const scenario = base.replace(/\.(kev|pcapng|jsonl)$/i, '');
  const r = analyzeQnxTrace(loaded.packets, { sourceLabel: base, scenario });
  return {
    file: sourceLabel(filePath),
    kind: loaded.kind,
    totalPackets: r.counts.total,
    counts: r.counts,
    verdict: r.verdict,
    ffiAxes: r.ffiAxes,
    findings: r.causalChain.map((c) => ({
      severity: c.severity,
      category: c.title,
      packetNo: c.packetNo,
      citation: c.citation,
      summary: c.detail,
      remediation: c.axis,
    })),
    remediationPatches: r.remediationPatches,
  };
}

async function cmdInspect(positionals, flags) {
  if (positionals.length !== 1) throw new CliUsageError('Usage: qnxshark inspect <file.kev|file.pcapng|-> [options]');
  const filePath = positionals[0];
  const maxEvents = parseNonNegIntFlag(flags['max-events'], 'max-events', 500000);
  const limit = parseNonNegIntFlag(flags.limit, 'limit', 40);
  const loaded = loadTracePackets(filePath, maxEvents);
  const matched = filterPackets(loaded.packets, flags.filter);
  const slice = matched.slice(0, Math.max(0, limit));

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          file: sourceLabel(filePath),
          kind: loaded.kind,
          totalPackets: loaded.packets.length,
          matchedPackets: matched.length,
          filter: flags.filter ?? '',
          packets: slice.map((p) => ({
            no: p.no,
            tick: p.tick,
            tSec: p.tSec,
            proto: p.proto,
            severity: p.severity,
            src: p.src,
            srcPid: p.srcPid,
            srcUid: p.srcUid,
            dst: p.dst,
            op: p.op,
            errCode: p.errCode,
            abilityName: p.abilityName,
            info: p.info,
          })),
        },
        null,
        2,
      ),
    );
    return;
  }

  console.log(
    `qnxshark inspect: ${sourceLabel(filePath)} (${loaded.kind}) · ${matched.length.toLocaleString()}/${loaded.packets.length.toLocaleString()} packets${flags.filter ? ` · filter="${flags.filter}"` : ''}`,
  );
  console.log('No.      Time(s)   Proto    Source                   Dst                      Status    Info');
  for (const p of slice) {
    const noStr = String(p.no).padEnd(8);
    const tStr = (p.tSec ?? 0).toFixed(4).padStart(8);
    const prStr = String(p.proto).padEnd(8);
    const srcStr = String(p.src).slice(0, 23).padEnd(24);
    const dstStr = String(p.dst).slice(0, 23).padEnd(24);
    const errStr = String(p.errCode).slice(0, 8).padEnd(9);
    console.log(`${noStr} ${tStr} ${prStr} ${srcStr} ${dstStr} ${errStr} ${p.info}`);
  }
}

async function cmdConvert(positionals, flags) {
  if (positionals.length < 1 || positionals.length > 2) throw new CliUsageError('Usage: qnxshark convert <input|-> <out.pcapng|-> [options]');
  const inPath = positionals[0];
  const outPath = flags.out ?? positionals[1] ?? (flags.stdout ? '-' : '');
  if (!outPath) {
    throw new CliUsageError('Missing output path: qnxshark convert <in.kev> <out.pcapng|-> (or --out <path> / --stdout)');
  }
  const maxEvents = parseNonNegIntFlag(flags['max-events'], 'max-events', 500000);
  const loaded = loadTracePackets(inPath, maxEvents);
  const matched = filterPackets(loaded.packets, flags.filter);
  const pcapBytes = encodePcapng(matched, {
    os: `${loaded.header?.sysname ?? 'QNX'} ${loaded.header?.sysRelease ?? '8.0.0'} ${loaded.header?.machine ?? 'x86_64'}`,
    app: `qnxshark CLI (${sourceLabel(inPath)})`,
  });

  if (outPath === '-' || flags.stdout) {
    await writeStdout(Buffer.from(pcapBytes));
    return;
  }
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, pcapBytes);
  console.log(`Converted ${matched.length.toLocaleString()} packets -> ${outPath} (${pcapBytes.length.toLocaleString()} bytes, LINKTYPE_USER0=147)`);
}

async function cmdAttach(positionals, flags) {
  if (positionals.length > 1) throw new CliUsageError('Usage: qnxshark attach [host[:port]] [options]');
  const targetArg = positionals[0] ?? '127.0.0.1';
  let hostPart = targetArg;
  let portPart;
  const ipv6Match = targetArg.match(/^\[([^\]]+)\](?::(\d+))?$/);
  if (ipv6Match) {
    hostPart = ipv6Match[1];
    portPart = ipv6Match[2];
  } else {
    const colonIdx = targetArg.lastIndexOf(':');
    if (colonIdx > -1 && targetArg.indexOf(':') === colonIdx) {
      hostPart = targetArg.slice(0, colonIdx);
      portPart = targetArg.slice(colonIdx + 1);
    }
  }
  const host = hostPart;
  if (!host || host.startsWith('-') || host.length > 253 || /[\s\x00-\x1f\x7f]/.test(host) || (net.isIP(host) === 0 && !/^[A-Za-z0-9.-]+$/.test(host))) {
    throw new CliUsageError('Invalid target host');
  }
  const mode = flags.mode ?? 'tcp_guardian';
  if (!['tcp_guardian', 'qconn', 'ssh', 'ssh_tracelogger'].includes(mode)) throw new CliUsageError(`Invalid mode '${mode}'`);
  if (flags.out !== undefined && flags.out === '') throw new CliUsageError('Invalid --out value: path must not be empty');
  const user = flags.user ?? 'root';
  if (!/^[A-Za-z0-9._-]+$/.test(user) || user.startsWith('-')) throw new CliUsageError('Invalid --user value');
  const defaultPort = mode === 'qconn' ? 8000 : mode === 'ssh' || mode === 'ssh_tracelogger' ? 22 : 9101;
  if (portPart !== undefined && flags.port !== undefined) {
    throw new CliUsageError('Specify port either in host:port or via --port, not both.');
  }
  const port = portPart !== undefined ? parsePortValue(portPart) : flags.port !== undefined ? parsePortValue(flags.port) : defaultPort;
  const rawSeconds = flags.seconds === undefined ? '2' : String(flags.seconds).trim();
  const seconds = /^\d+(?:\.\d+)?$/.test(rawSeconds) ? Number(rawSeconds) : NaN;
  if (!Number.isFinite(seconds) || seconds <= 0 || seconds > 30) {
    throw new CliUsageError(`Invalid --seconds value '${flags.seconds}': expected a number in (0, 30].`);
  }
  if (flags.filter) {
    const compiled = compileDisplayFilter(flags.filter);
    if (!compiled.valid) throw new CliUsageError(`Invalid display filter '${flags.filter}': ${compiled.error}`);
  }

  if (mode === 'qconn') {
    const qc = new QconnClient(host, port);
    const snap = await qc.inspectTarget(6000);
    if (flags.json) {
      console.log(JSON.stringify({ mode: 'qconn', host, port, ...snap }, null, 2));
    } else {
      console.log(`qconn attached @ ${host}:${port} (${snap.banner})`);
      console.log(`Info: ${snap.infoText}`);
      console.log(`Running QNX processes (${snap.processCount}):`);
      for (const p of snap.processes) {
        console.log(`  ${p}`);
      }
    }
    return;
  }

  const connector = new QnxTargetConnector({ rootDir: ROOT, qnxPort: port });
  try {
    const mappedMode = mode === 'ssh' ? 'ssh_tracelogger' : mode;
    await connector.connectTarget({ mode: mappedMode, host, port, user });
    const parsed = await connector.pullLiveKev(seconds);
    const matched = filterPackets(parsed.packets, flags.filter);
    if (flags.out) {
      const pcapBytes = encodePcapng(matched, { os: 'QNX 8.0.0 x86_64', app: `qnxshark attach ${host}:${port}` });
      if (flags.out === '-') {
        await writeStdout(Buffer.from(pcapBytes));
        return;
      }
      fs.mkdirSync(path.dirname(path.resolve(flags.out)), { recursive: true });
      fs.writeFileSync(flags.out, pcapBytes);
      console.log(`Captured ${matched.length.toLocaleString()} live QNX events -> ${flags.out}`);
    } else if (flags.json) {
      console.log(JSON.stringify({ host, port, mode: mappedMode, summary: parsed.summary, sample: matched.slice(0, 25) }, null, 2));
    } else {
      console.log(`Captured ${matched.length.toLocaleString()} live QNX 8.0 kernel events from ${host}:${port}`);
    }
  } finally {
    connector.shutdown();
  }
}

async function cmdDiagnose(positionals, flags) {
  if (positionals.length !== 1) throw new CliUsageError('Usage: qnxshark diagnose <file.kev|file.pcapng|-> [options]');
  const filePath = positionals[0];
  const maxEvents = parseNonNegIntFlag(flags['max-events'], 'max-events', 500000);
  const loaded = loadTracePackets(filePath, maxEvents);
  const report = runDiagnoseReport(filePath, loaded);
  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(`qnxshark diagnose: ${report.file} (${report.totalPackets.toLocaleString()} packets)`);
  console.log(`Verdict: ${report.verdict}`);
  for (const f of report.findings) {
    console.log(`  [${f.severity.toUpperCase()}] ${f.category} (${f.citation}): ${f.summary}`);
    console.log(`    Remediation: ${f.remediation}`);
  }
}

async function main() {
  const { positionals, flags } = parseCliArgs(process.argv.slice(2));
  if (flags.version) {
    console.log(`qnxshark ${VERSION}`);
    return;
  }
  const sub = positionals[0];
  if (!sub || flags.help) {
    printHelp();
    process.exit(0);
  }
  const rest = positionals.slice(1);
  if (sub === 'inspect') await cmdInspect(rest, flags);
  else if (sub === 'convert') await cmdConvert(rest, flags);
  else if (sub === 'attach') await cmdAttach(rest, flags);
  else if (sub === 'diagnose') await cmdDiagnose(rest, flags);
  else {
    throw new CliUsageError(`Unknown subcommand '${sub}'. Run with --help for usage.`);
  }
}

process.stdout.on('error', (err) => {
  if (err?.code === 'EPIPE') {
    process.exitCode = 0;
    return;
  }
  console.error(`qnxshark output error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});

main().catch((err) => {
  if (err?.code === 'EPIPE') {
    process.exitCode = 0;
    return;
  }
  console.error(`qnxshark error: ${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = err instanceof CliUsageError ? 2 : 1;
});
