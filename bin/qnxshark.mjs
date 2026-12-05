#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseKev } from '../shared/kevParser.mjs';
import { decodePcapng, encodePcapng } from '../shared/pcapngCodec.mjs';
import { compileDisplayFilter } from '../shared/qnxFilterCore.mjs';
import { QconnClient, QnxTargetConnector } from '../server/qnxConnector.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');

function printHelp() {
  console.log(`qnxshark — Standalone Wireshark-grade QNX 8.0 Microkernel Trace CLI

Usage:
  qnxshark inspect <file.kev|file.pcapng> [--filter "<expr>"] [--limit N] [--max-events N] [--json]
  qnxshark convert <in.kev|in.pcapng> <out.pcapng|-> [--filter "<expr>"] [--max-events N]
  qnxshark attach <host[:port]> [--mode tcp_guardian|qconn|ssh] [--seconds N] [--out <file.pcapng>] [--filter "<expr>"] [--user root] [--json]
  qnxshark diagnose <file.kev|file.pcapng> [--max-events N] [--json]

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
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--help' || a === '-h') {
      flags.help = true;
    } else if (a === '--json') {
      flags.json = true;
    } else if (a === '--stdout') {
      flags.stdout = true;
    } else if (a.startsWith('--') && i + 1 < argv.length) {
      const k = a.slice(2);
      flags[k] = argv[++i];
    } else {
      positionals.push(a);
    }
  }
  return { positionals, flags };
}

function loadTracePackets(filePath, maxEvents = 500000) {
  if (!filePath || !fs.existsSync(filePath)) {
    throw new Error(`Trace file not found: ${filePath || '(empty)'}`);
  }
  const buf = fs.readFileSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const head = buf.subarray(0, 64).toString('latin1');
  if (head.includes('TRACE_HEADER_BEGIN::') || ext === '.kev') {
    const parsed = parseKev(buf, { sourceFile: path.basename(filePath), maxEvents });
    return { kind: 'kev', header: parsed.header, packets: parsed.packets, summary: parsed.summary };
  }
  const decoded = decodePcapng(buf);
  return {
    kind: 'pcapng',
    header: { sysname: 'QNX', sysRelease: '8.0.0', machine: 'x86_64' },
    packets: decoded.packets,
    summary: { sourceFile: path.basename(filePath), packetCount: decoded.packets.length, interfaces: decoded.interfaces },
  };
}

function filterPackets(packets, filterExpr) {
  if (!filterExpr) return packets;
  const compiled = compileDisplayFilter(filterExpr);
  if (!compiled.valid) {
    throw new Error(`Invalid display filter '${filterExpr}': ${compiled.error}`);
  }
  return packets.filter(compiled.predicate);
}

function runDiagnoseReport(filePath, loaded) {
  const packets = loaded.packets;
  const epermPkts = packets.filter((p) => p.errCode === 'EPERM');
  const shmDenyPkts = packets.filter((p) => p.errCode === 'ESRCH' || String(p.op).includes('SHM_HIJACK'));
  const signalPkts = packets.filter((p) => p.proto === 'SIGNAL' && (p.sigNum === 9 || p.sigNum === 11 || String(p.errCode).includes('SIG')));
  const respawnPkts = packets.filter((p) => p.proto === 'PROCMGR' && (String(p.op).includes('PROCCREATE') || String(p.op).includes('PROCESS_DEATH')));
  const sporadicPkts = packets.filter((p) => String(p.op).includes('SPORADIC') || p.proto === 'SCHED');
  const watchdogPkts = packets.filter((p) => p.proto === 'PULSE' || String(p.info).toLowerCase().includes('watchdog'));
  const crashPkts = packets.filter((p) => p.arch === 'mono' && p.severity === 'crit');

  const findings = [];
  if (signalPkts.length > 0) {
    const p0 = signalPkts[0];
    findings.push({
      severity: 'crit',
      category: 'Process Fault Containment',
      packetNo: p0.no,
      citation: `#${p0.no}`,
      summary: `Kernel observed ${signalPkts.length} critical POSIX signal event(s) (${p0.errCode || p0.op}) isolated inside unprivileged MMU address space.`,
      remediation: 'Verify procmgr process-death pulse handler (MsgRegisterEvent + PROCMGR_EVENT_PROCESS_DEATH) respawns replacement server cleanly.',
    });
  }
  if (epermPkts.length > 0) {
    const p0 = epermPkts[0];
    findings.push({
      severity: 'crit',
      category: 'Ability / Secpol Privilege Block',
      packetNo: p0.no,
      citation: `#${p0.no}`,
      summary: `${epermPkts.length} unauthorized iofunc_client_info_able() request(s) blocked with EPERM (${p0.abilityName} by pid=${p0.srcPid}).`,
      remediation: 'Inspect secpol type transition & procmgr_ability() flags (RNLI) if this client was intended to hold actuator write capability.',
    });
  }
  if (shmDenyPkts.length > 0) {
    const p0 = shmDenyPkts[0];
    findings.push({
      severity: 'crit',
      category: 'Zero-Copy SHM Access Denial',
      packetNo: p0.no,
      citation: `#${p0.no}`,
      summary: `Kernel rejected ${shmDenyPkts.length} cross-PID shm_open_handle() hijack attempt(s) with ESRCH.`,
      remediation: 'Expected behavior: keep shm_create_handle() scoped explicitly to planner PID with O_RDONLY.',
    });
  }
  if (sporadicPkts.length > 0) {
    const p0 = sporadicPkts[0];
    findings.push({
      severity: 'allow',
      category: 'CPU Budget Governance',
      packetNo: p0.no,
      citation: `#${p0.no}`,
      summary: `SCHED_SPORADIC replenishment telemetry detected (${sporadicPkts.length} record(s), first at #${p0.no}).`,
      remediation: 'Critical safety loops remain protected at FIFO 18f/17f/16f/14f while untrusted IVI drops 10 -> 2 on budget exhaustion.',
    });
  }
  if (respawnPkts.length > 0) {
    const p0 = respawnPkts[0];
    findings.push({
      severity: 'warn',
      category: 'Automatic Server Recovery',
      packetNo: p0.no,
      citation: `#${p0.no}`,
      summary: `Observed ${respawnPkts.length} procmgr process lifecycle/respawn record(s) (first at #${p0.no}).`,
      remediation: 'Ensure 35 ms CLOCK_MONOTONIC brake/motor watchdogs disarm only after respawned server passes handshake.',
    });
  }
  if (crashPkts.length > 0) {
    const p0 = crashPkts[0];
    findings.push({
      severity: 'crit',
      category: 'Monolithic Single-Process Failure',
      packetNo: p0.no,
      citation: `#${p0.no}`,
      summary: `Monolithic baseline suffered uncontained fault (${crashPkts.length} record(s), first at #${p0.no}) in shared address space.`,
      remediation: 'Migrate fused responsibilities into separate non-root QNX resource managers confined by aegis.secpol.',
    });
  }

  return {
    file: path.basename(filePath),
    kind: loaded.kind,
    totalPackets: packets.length,
    counts: {
      eperm: epermPkts.length,
      shmDenied: shmDenyPkts.length,
      signals: signalPkts.length,
      respawns: respawnPkts.length,
      sporadic: sporadicPkts.length,
      watchdogs: watchdogPkts.length,
    },
    verdict:
      findings.length > 0
        ? `Analyzed ${packets.length.toLocaleString()} packets: identified ${findings.length} kernel isolation / fault event(s).`
        : `Nominal QNX 8.0 trace across ${packets.length.toLocaleString()} packets (zero kernel faults or EPERM violations).`,
    findings,
  };
}

async function cmdInspect(positionals, flags) {
  const filePath = positionals[0];
  const maxEvents = Number(flags['max-events'] ?? 500000);
  const limit = Number(flags.limit ?? 40);
  const loaded = loadTracePackets(filePath, maxEvents);
  const matched = filterPackets(loaded.packets, flags.filter);
  const slice = matched.slice(0, Math.max(0, limit));

  if (flags.json) {
    console.log(
      JSON.stringify(
        {
          file: path.basename(filePath),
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
    `qnxshark inspect: ${path.basename(filePath)} (${loaded.kind}) · ${matched.length.toLocaleString()}/${loaded.packets.length.toLocaleString()} packets${flags.filter ? ` · filter="${flags.filter}"` : ''}`,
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
  const inPath = positionals[0];
  const outPath = positionals[1];
  if (!outPath) {
    throw new Error('Missing output path: qnxshark convert <in.kev> <out.pcapng|->');
  }
  const maxEvents = Number(flags['max-events'] ?? 500000);
  const loaded = loadTracePackets(inPath, maxEvents);
  const matched = filterPackets(loaded.packets, flags.filter);
  const pcapBytes = encodePcapng(matched, {
    os: `${loaded.header?.sysname ?? 'QNX'} ${loaded.header?.sysRelease ?? '8.0.0'} ${loaded.header?.machine ?? 'x86_64'}`,
    app: `qnxshark CLI (${path.basename(inPath)})`,
  });

  if (outPath === '-' || flags.stdout) {
    process.stdout.write(Buffer.from(pcapBytes));
    return;
  }
  fs.mkdirSync(path.dirname(path.resolve(outPath)), { recursive: true });
  fs.writeFileSync(outPath, pcapBytes);
  console.log(`Converted ${matched.length.toLocaleString()} packets -> ${outPath} (${pcapBytes.length.toLocaleString()} bytes, LINKTYPE_USER0=147)`);
}

async function cmdAttach(positionals, flags) {
  const targetArg = positionals[0] || '127.0.0.1:9101';
  const [hostPart, portPart] = targetArg.split(':');
  const host = hostPart || '127.0.0.1';
  const mode = flags.mode || 'tcp_guardian';
  const defaultPort = mode === 'qconn' ? 8000 : mode === 'ssh' || mode === 'ssh_tracelogger' ? 22 : 9101;
  const port = Number(portPart ?? flags.port ?? defaultPort);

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
    await connector.connectTarget({ mode: mappedMode, host, port, user: flags.user || 'root' });
    const parsed = await connector.pullLiveKev(Number(flags.seconds ?? 2));
    const matched = filterPackets(parsed.packets, flags.filter);
    if (flags.out) {
      const pcapBytes = encodePcapng(matched, { os: 'QNX 8.0.0 x86_64', app: `qnxshark attach ${host}:${port}` });
      if (flags.out === '-') {
        process.stdout.write(Buffer.from(pcapBytes));
        return;
      }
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
  const filePath = positionals[0];
  const maxEvents = Number(flags['max-events'] ?? 500000);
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
    throw new Error(`Unknown subcommand '${sub}'. Run with --help for usage.`);
  }
}

main().catch((err) => {
  console.error(`qnxshark error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
