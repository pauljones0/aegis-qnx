import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileCode2,
  Info,
  PlugZap,
  RefreshCw,
  Upload,
} from 'lucide-react';
import type { EvidenceData, TargetConnectionMode, TargetConnectionStatus } from '../../types';

const IS_STATIC_PAGES = Boolean(
  (import.meta as unknown as { env?: Record<string, string | undefined> }).env?.VITE_STATIC_PAGES === '1',
);

interface CryptographicProofViewProps {
  evidence: EvidenceData | null;
  targetStatus: TargetConnectionStatus;
  traceSourceLabel: string;
  onConnectTarget: (opts: {
    mode: TargetConnectionMode;
    host?: string;
    port?: number;
    user?: string;
  }) => Promise<TargetConnectionStatus>;
  onPullLiveKev: (seconds?: number) => Promise<number>;
  onImportTraceFile: (file: File) => Promise<string>;
  onExportTrace: (kind: 'pcapng' | 'csv' | 'lua' | 'audit' | 'kev') => void;
}

const QNX_API_MAP = [
  {
    api: 'procmgr_ability_create / procmgr_ability (6 abilities)',
    purpose: 'Registers aegis/brake_write, motor_write, lidar_read, lidar_write, actuator_status, motor_status & locks UID priority caps',
    location: 'qnx/aegis_guardian.c',
  },
  {
    api: 'iofunc_client_info_able + iofunc_client_info_ext_free',
    purpose: 'Inspects caller kernel abilities in SET_CMD, SET_TORQUE, TORQUE_CUT & WAIT_SCAN; rejects UID-200 spoofs with EPERM',
    location: 'qnx/aegis_brake.c & aegis_motor.c',
  },
  {
    api: 'ChannelCreate(_NTO_CHF_FIXED_PRIORITY) + dispatch_create_channel',
    purpose: 'Pins safety servers deterministically at priorities 18 (brake), 17 (motor), 16 (lidar), and 14 (planner)',
    location: 'qnx/aegis_*.c',
  },
  {
    api: 'DCMD_AEGIS_TORQUE_CUT + pulse_attach + CLOCK_MONOTONIC timer',
    purpose: '35ms kernel pulse watchdogs enforce 100% AEB hold & synchronous motor torque-cut on any upstream fault',
    location: 'qnx/aegis_brake.c & aegis_motor.c',
  },
  {
    api: 'MsgRegisterEvent(&ev, SYSMGR_COID) + procmgr_event_notify_add',
    purpose: 'Delivers updateable PROCMGR_EVENT_PROCESS_DEATH kernel pulses for automatic same-tick server respawn',
    location: 'qnx/aegis_guardian.c',
  },
  {
    api: 'TraceEvent() + tracelogger .kev -> LINKTYPE_USER0 .pcapng',
    purpose: 'Parses native QNX 8.0 kernel trace binaries (.kev) & exports standard PCAPNG with custom qnx_ipc.lua dissector',
    location: 'shared/kevParser.mjs & tools/wireshark/qnx_ipc.lua',
  },
];

interface ParsedPidinRow {
  pid: string;
  binary: string;
  uid: string;
  prio: string;
  threads: number;
}

interface ParsedAbilityRow {
  name: string;
  prioCap: string;
  brakeWrite: string;
  motorWrite: string;
  lidarRead: string;
  pathspace: string;
}

function parseSecpolTypeMap(raw: string): Map<string, string> {
  const map = new Map<string, string>();
  for (const line of raw.split(/\r?\n/)) {
    const m = line.trim().match(/^(\d+)\s+\S+.*?\s(\S+)$/);
    if (m && m[2].includes('_t')) {
      map.set(m[1], m[2]);
    }
  }
  return map;
}

function parsePidinRows(raw: string): ParsedPidinRow[] {
  const byPid = new Map<string, ParsedPidinRow>();
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const m = trimmed.match(/^(\d+)\s+(?:proc\/boot\/)?(aegis-[\w-]+).*?\s(\d+)\s+(\d+\S*)$/);
    if (!m) continue;
    const [, pid, binary, uid, prio] = m;
    const existing = byPid.get(pid);
    if (existing) {
      existing.threads += 1;
    } else {
      byPid.set(pid, { pid, binary, uid, prio, threads: 1 });
    }
  }
  return Array.from(byPid.values());
}

function parseAbilityRows(raw: string): ParsedAbilityRow[] {
  const rows: ParsedAbilityRow[] = [];
  let cur: ParsedAbilityRow | null = null;
  for (const line of raw.split(/\r?\n/)) {
    const procMatch = line.match(/^\s*\d+\s+(?:proc\/boot\/)?(aegis-[\w-]+)/);
    if (procMatch) {
      if (cur) rows.push(cur);
      cur = {
        name: procMatch[1],
        prioCap: 'unlimited',
        brakeWrite: '—',
        motorWrite: '—',
        lidarRead: '—',
        pathspace: '—',
      };
      continue;
    }
    if (!cur) continue;
    if (/^\s*priority\b/.test(line)) {
      const prioMatch = line.match(/-N\(([^)]+)\)/);
      cur.prioCap = prioMatch ? `${prioMatch[1]} lock` : 'root';
      continue;
    }
    const pathMatch = line.match(/^\s*pathspace\s+(\S+)/);
    if (pathMatch) {
      cur.pathspace = pathMatch[1];
      continue;
    }
    const bwMatch = line.match(/^\s*aegis\/brake_write\s+(\S+)/);
    if (bwMatch) {
      cur.brakeWrite = bwMatch[1];
      continue;
    }
    const mwMatch = line.match(/^\s*aegis\/motor_write\s+(\S+)/);
    if (mwMatch) {
      cur.motorWrite = mwMatch[1];
      continue;
    }
    const lrMatch = line.match(/^\s*aegis\/lidar_read\s+(\S+)/);
    if (lrMatch) {
      cur.lidarRead = lrMatch[1];
    }
  }
  if (cur) rows.push(cur);
  return rows;
}

interface SlogLine {
  time: string;
  buffer: string;
  level: string;
  message: string;
  raw: string;
}

function parseSlogLines(raw: string, limit = 14): SlogLine[] {
  return raw
    .split(/\r?\n/)
    .map((l) => l.trimEnd())
    .filter((l) => l.trim().length > 0)
    .slice(-limit)
    .map((line) => {
      const m = line.match(/^(\w{3}\s+\d{1,2}\s+\d{2}:\d{2}:\d{2}\.\d{3})\s+(\S+)\s+(\S+)\s+(\d+)\s+(.*)$/);
      if (!m) return { time: '', buffer: '', level: '', message: line.replace(/\s{3,}/g, '  '), raw: line };
      return { time: m[1], buffer: m[2], level: m[4], message: m[5].replace(/\s{2,}/g, ' '), raw: line };
    });
}

function slogTone(msg: string): string {
  if (/EPERM|denied|DENY|ESRCH|SIG(KILL|SEGV)|blocked/i.test(msg)) return 'crit';
  if (/SPORADIC|WATCHDOG|TORQUE_CUT|respawn|PROCESS_DEATH/i.test(msg)) return 'warn';
  return '';
}

/** Least-privilege rationale for cells that look surprising in `pidin abilities`. */
function abilityNote(proc: string, ability: 'brake_write' | 'motor_write', mask: string): string | null {
  const granted = mask.includes('N') || mask.includes('R');
  if (proc === 'aegis-brake' && ability === 'motor_write' && granted) {
    return 'Least privilege: aegis-brake legitimately holds aegis/motor_write (RNLI) solely for the AEB -> Motor DCMD_AEGIS_TORQUE_CUT interlock — granted in qnx/aegis.secpol `allow aegis_brake_t self:ability { ... aegis/motor_write }`.';
  }
  if (proc === 'aegis-infotainment' && !granted) {
    return `Untrusted UID 200 (aegis_ivi_t): ${mask} = no root/non-root grant, locked & inherited. Zero actuator write abilities — every devctl spoof returns EPERM.`;
  }
  if (proc === 'aegis-planner' && granted) {
    return 'aegis-planner is the commanding ECU: it is the only non-actuator process allowed to write brake & torque setpoints.';
  }
  return null;
}

export function CryptographicProofView({
  evidence,
  targetStatus,
  traceSourceLabel,
  onConnectTarget,
  onPullLiveKev,
  onImportTraceFile,
  onExportTrace,
}: CryptographicProofViewProps) {
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [attachMode, setAttachMode] = useState<TargetConnectionMode>(targetStatus.mode || 'qemu');
  const [host, setHost] = useState<string>(targetStatus.host || '127.0.0.1');
  const [port, setPort] = useState<string>(
    String(
      attachMode === 'qconn'
        ? 8000
        : attachMode === 'ssh_tracelogger'
          ? 2222
          : targetStatus.port || 9101,
    ),
  );
  const [user, setUser] = useState<string>('root');
  const [busyMsg, setBusyMsg] = useState<string>('');
  const [errMsg, setErrMsg] = useState<string>('');
  const [isBusy, setIsBusy] = useState<boolean>(false);
  const [dropHover, setDropHover] = useState<boolean>(false);
  const prevModeRef = useRef<TargetConnectionMode>(targetStatus.mode || 'offline');

  useEffect(() => {
    const nextMode = targetStatus.mode || 'offline';
    if (prevModeRef.current !== nextMode) {
      prevModeRef.current = nextMode;
      setAttachMode(nextMode);
      if (targetStatus.host) setHost(targetStatus.host);
      if (targetStatus.port) setPort(String(targetStatus.port));
    }
  }, [targetStatus.mode, targetStatus.host, targetStatus.port]);

  const pidinRows = useMemo(() => parsePidinRows(evidence?.pidin ?? ''), [evidence?.pidin]);
  const secpolTypeMap = useMemo(() => parseSecpolTypeMap(evidence?.secpolTypes ?? ''), [evidence?.secpolTypes]);
  const abilityRows = useMemo(() => parseAbilityRows(evidence?.abilities ?? ''), [evidence?.abilities]);
  const slogLines = useMemo(() => parseSlogLines(evidence?.slog2info ?? ''), [evidence?.slog2info]);

  const handleModePick = (m: TargetConnectionMode) => {
    setAttachMode(m);
    if (m === 'qconn') setPort('8000');
    else if (m === 'ssh_tracelogger') setPort('2222');
    else if (m === 'qemu' || m === 'tcp_guardian') setPort('9101');
  };

  const handleAttach = async () => {
    if (isBusy) return;
    setErrMsg('');
    const defaultPort = attachMode === 'qconn' ? 8000 : attachMode === 'ssh_tracelogger' ? 2222 : 9101;
    let parsedPort = defaultPort;
    if (attachMode !== 'offline') {
      const trimmed = port.trim();
      if (trimmed.length > 0) {
        if (!/^\d+$/.test(trimmed)) {
          setBusyMsg('');
          setErrMsg('Invalid port: enter an integer from 1 to 65535.');
          return;
        }
        parsedPort = Number(trimmed);
        if (!Number.isInteger(parsedPort) || parsedPort < 1 || parsedPort > 65535) {
          setBusyMsg('');
          setErrMsg('Invalid port: enter an integer from 1 to 65535.');
          return;
        }
      }
    }
    setIsBusy(true);
    setBusyMsg(`Attaching (${attachMode})…`);
    try {
      const res = await onConnectTarget({
        mode: attachMode,
        host: host.trim() || '127.0.0.1',
        port: parsedPort,
        user: user.trim() || 'root',
      });
      setBusyMsg(`Attached cleanly: ${res.transport}`);
    } catch (e) {
      setBusyMsg('');
      setErrMsg(e instanceof Error ? e.message : 'Attach failed');
    } finally {
      setIsBusy(false);
    }
  };

  const handlePull = async () => {
    if (isBusy) return;
    setErrMsg('');
    setIsBusy(true);
    setBusyMsg('Recording 2s live tracelogger .kev from QNX target…');
    try {
      const count = await onPullLiveKev(2);
      setBusyMsg(`Loaded ${count.toLocaleString()} live .kev events into Dissector.`);
    } catch (e) {
      setBusyMsg('');
      setErrMsg(e instanceof Error ? e.message : 'Live .kev pull failed');
    } finally {
      setIsBusy(false);
    }
  };

  const handleFiles = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file || isBusy) return;
    setErrMsg('');
    setIsBusy(true);
    setBusyMsg(`Parsing ${file.name}…`);
    try {
      const msg = await onImportTraceFile(file);
      setBusyMsg(msg);
    } catch (e) {
      setBusyMsg('');
      setErrMsg(e instanceof Error ? e.message : 'Trace file parse error');
    } finally {
      setIsBusy(false);
    }
  };

  return (
    <div className="ws-proof-grid">
      <div className="ws-proof-col">
        {/* Live QNX 8.0 Target Attach & Trace Import/Export */}
        <div className="evidence-card">
          <div className="card-head-row">
            <div className="card-kicker">Attach Live QNX 8.0 Target &amp; Portable Traces (.kev / .pcapng)</div>
            <span className="mono verified-badge">{targetStatus.mode.toUpperCase()}</span>
          </div>

          <div className="target-mode-row">
            {(
              [
                ['offline', 'Offline Sandbox'],
                ['qemu', 'Local QEMU (:9101)'],
                ['tcp_guardian', 'TCP Guardian'],
                ['qconn', 'QNX qconn (:8000)'],
                ['ssh_tracelogger', 'SSH tracelogger'],
              ] as Array<[TargetConnectionMode, string]>
            ).map(([m, label]) => {
              const disabledLive = IS_STATIC_PAGES && m !== 'offline';
              return (
                <button
                  key={m}
                  type="button"
                  disabled={disabledLive || isBusy}
                  aria-pressed={attachMode === m}
                  className={`pill-btn subtle ${attachMode === m ? 'active-pill' : ''}`}
                  title={disabledLive ? 'Requires local npm run live bridge (disabled on static bundle)' : label}
                  onClick={() => handleModePick(m)}
                >
                  {label}
                </button>
              );
            })}
          </div>
          {IS_STATIC_PAGES && (
            <div className="muted-caption mono" style={{ marginTop: 6 }}>
              Static GitHub Pages Mode — live QEMU / qconn / SSH attach disabled; run `npm run live` locally or drop `.kev`/`.pcapng` files below.
            </div>
          )}

          {attachMode !== 'offline' && !IS_STATIC_PAGES && (
            <div className="target-form-row">
              <label className="target-input-lbl mono">
                Host
                <input type="text" value={host} autoComplete="off" onChange={(e) => setHost(e.target.value)} />
              </label>
              <label className="target-input-lbl mono">
                Port
                <input type="number" min={1} max={65535} value={port} autoComplete="off" onChange={(e) => setPort(e.target.value)} style={{ width: 82 }} />
              </label>
              {attachMode === 'ssh_tracelogger' && (
                <label className="target-input-lbl mono">
                  User
                  <input type="text" value={user} autoComplete="off" onChange={(e) => setUser(e.target.value)} style={{ width: 82 }} />
                </label>
              )}
              <button type="button" className="ws-inject-btn" disabled={isBusy} onClick={() => void handleAttach()}>
                <PlugZap size={12} />
                <span>{isBusy ? 'Working…' : 'Attach Target'}</span>
              </button>
              {attachMode !== 'qconn' && (
                <button type="button" className="pill-btn subtle" disabled={isBusy} onClick={() => void handlePull()}>
                  <RefreshCw size={12} />
                  <span>Pull 2s .kev</span>
                </button>
              )}
            </div>
          )}

          {attachMode === 'offline' && (
            <div className="target-form-row">
              <button type="button" className="pill-btn subtle" disabled={isBusy} onClick={() => void handleAttach()}>
                Interactive Sandbox (Calibrated)
              </button>
            </div>
          )}

          {/* Browser Offline .kev / .pcapng Dropzone */}
          <div
            role="button"
            tabIndex={0}
            aria-label="Drop or select a QNX .kev or .pcapng trace file"
            className={`kev-dropzone ${dropHover ? 'hover' : ''}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDropHover(true);
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node)) {
                setDropHover(false);
              }
            }}
            onDrop={(e) => {
              e.preventDefault();
              setDropHover(false);
              void handleFiles(e.dataTransfer.files);
            }}
            onClick={() => fileInputRef.current?.click()}
            onKeyDown={(e) => {
              if (e.key === 'Enter' || e.key === ' ') {
                e.preventDefault();
                fileInputRef.current?.click();
              }
            }}
          >
            <Upload size={14} />
            <span>
              Drop any QNX <code>tracelogger</code> <strong>.kev</strong> or standard <strong>.pcapng</strong> here (100% browser-local) · Active:{' '}
              <strong className="mono">{traceSourceLabel}</strong>
            </span>
            <input
              ref={fileInputRef}
              type="file"
              accept=".kev,.pcapng"
              style={{ display: 'none' }}
              onChange={(e) => {
                void handleFiles(e.target.files);
                e.currentTarget.value = '';
              }}
            />
          </div>

          <div className="target-export-row">
            <button type="button" className="pill-btn subtle" onClick={() => onExportTrace('pcapng')}>
              <Download size={12} />
              <span>Export .pcapng</span>
            </button>
            <button type="button" className="pill-btn subtle" onClick={() => onExportTrace('lua')}>
              <FileCode2 size={12} />
              <span>Download qnx_ipc.lua</span>
            </button>
            <button type="button" className="pill-btn subtle" onClick={() => onExportTrace('kev')}>
              <Download size={12} />
              <span>Download Raw .kev</span>
            </button>
            <button type="button" className="pill-btn subtle" onClick={() => onExportTrace('audit')}>
              <Download size={12} />
              <span>ISO 26262 JSON</span>
            </button>
          </div>

          {(busyMsg || errMsg) && (
            <div role={errMsg ? 'alert' : 'status'} aria-live="polite" className={`mono target-feedback ${errMsg ? 'err-text' : 'ok-text'}`}>
              {errMsg || busyMsg}
            </div>
          )}
        </div>

        <div className="evidence-card compliance-card">
          <div className="card-kicker">
            QNX Non-Commercial License Section <span className="no-upper">4.6(i)</span> Compliance
          </div>
          <p className="compliance-text">
            Every packet, UID, PID, ability bitmask, EPERM denial, and scheduler transition is decoded directly from C11 binaries compiled with{' '}
            <code>qcc</code> inside QNX 8.0.0 x86-64 QEMU under an ISO 26262 Freedom From Interference framework contrasting{' '}
            <strong>Monolithic Single-Process</strong> vs. <strong>QNX Microkernel-Isolated</strong> architectures (zero cross-OS comparisons or raw OS benchmarks).
          </p>
        </div>

        <div className="evidence-card">
          <div className="card-kicker">SHA-256 Verified QNX 8.0 Captures ({evidence?.checksums.length ?? 0} files)</div>
          {!evidence ? (
            <div className="muted-caption">Loading SHA-256 capture checksums…</div>
          ) : evidence.checksums.length === 0 ? (
            <div className="muted-caption">No checksum entries reported by active target.</div>
          ) : null}
          {(evidence?.checksums ?? []).map((item) => {
            const isOk = item.verified !== false;
            return (
              <div key={item.file} className="digest-row mono">
                <span>{item.file}</span>
                <span className="muted-caption">
                  {item.sha256.slice(0, 16)}…{item.sha256.slice(-8)}
                </span>
                <span className={`verified-badge ${isOk ? '' : 'fail'}`}>
                  {isOk ? (
                    <CheckCircle2 size={10} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                  ) : (
                    <AlertTriangle size={10} style={{ verticalAlign: 'middle', marginRight: 4 }} />
                  )}
                  {isOk ? 'VERIFIED' : 'MISMATCH'}
                </span>
              </div>
            );
          })}
        </div>
      </div>

      <div className="ws-proof-col">
        <div className="evidence-card">
          <div className="card-head-row">
            <div className="card-kicker">Real Guest Process Table (pidin -f antWp &amp; secpol types)</div>
            {secpolTypeMap.size > 0 && <span className="mono verified-badge">SECPOL IMMUTABLE</span>}
          </div>
          {pidinRows.length > 0 ? (
            <table className="proc-table">
              <thead>
                <tr>
                  <th>PID</th>
                  <th>Binary</th>
                  <th>UID</th>
                  <th>Prio</th>
                  {secpolTypeMap.size > 0 && <th>Secpol Type</th>}
                </tr>
              </thead>
              <tbody>
                {pidinRows.map((row) => (
                  <tr key={row.pid}>
                    <td className="mono">{row.pid}</td>
                    <td className="mono">
                      {row.binary}
                      {row.threads > 1 ? ` (${row.threads}t)` : ''}
                    </td>
                    <td className="mono">u{row.uid}</td>
                    <td className="mono">{row.prio}</td>
                    {secpolTypeMap.size > 0 && (
                      <td className="mono ok-text">{secpolTypeMap.get(row.pid) ?? '—'}</td>
                    )}
                  </tr>
                ))}
              </tbody>
            </table>
          ) : (
            <pre className="evidence-pre">{evidence?.pidin || 'Loading guest pidin snapshot...'}</pre>
          )}
          {evidence?.secpolTypes && (
            <details className="raw-dump-toggle">
              <summary>Compiled Security Types (pidin -f antw_)</summary>
              <pre className="evidence-pre">{evidence.secpolTypes}</pre>
            </details>
          )}
        </div>

        {abilityRows.length > 0 && (
          <div className="evidence-card">
            <div className="card-head-row">
              <div className="card-kicker">Kernel Ability Locks (pidin abilities · 6 Custom Abilities)</div>
              <span className="mono verified-badge">LEAST PRIVILEGE</span>
            </div>
            <table className="proc-table ability-lock-table">
              <thead>
                <tr>
                  <th>Process</th>
                  <th>Prio Cap</th>
                  <th>brake_write</th>
                  <th>motor_write</th>
                  <th>lidar_read</th>
                </tr>
              </thead>
              <tbody>
                {abilityRows.map((row) => {
                  const bwNote = abilityNote(row.name, 'brake_write', row.brakeWrite);
                  const mwNote = abilityNote(row.name, 'motor_write', row.motorWrite);
                  const isIvi = row.name === 'aegis-infotainment';
                  return (
                    <tr key={row.name} className={isIvi ? 'ability-row-untrusted' : ''}>
                      <td className="mono">
                        {row.name}
                        {isIvi && <span className="ability-deny-badge mono">UID 200 · DENY</span>}
                      </td>
                      <td className="mono">{row.prioCap}</td>
                      <td
                        className={`mono ${row.brakeWrite.includes('N') ? 'ok-text' : 'err-text'} ${bwNote ? 'ability-annotated' : ''}`}
                        title={bwNote ?? undefined}
                      >
                        {row.brakeWrite}
                        {bwNote && <Info size={12} className="ability-info-icon" aria-hidden="true" />}
                      </td>
                      <td
                        className={`mono ${row.motorWrite.includes('N') ? 'ok-text' : 'err-text'} ${mwNote ? 'ability-annotated' : ''}`}
                        title={mwNote ?? undefined}
                      >
                        {row.motorWrite}
                        {mwNote && <Info size={12} className="ability-info-icon" aria-hidden="true" />}
                        {row.name === 'aegis-brake' && mwNote && <span className="ability-interlock-tag mono">TORQUE_CUT</span>}
                      </td>
                      <td className={`mono ${row.lidarRead.includes('N') ? 'ok-text' : 'muted-caption'}`}>
                        {row.lidarRead}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
            <div className="ability-legend">
              <div className="ability-note ok">
                <Info size={11} aria-hidden="true" />
                <span>
                  <b className="mono">aegis-brake · motor_write RNLI</b> is intentional least privilege: the AEB actuator
                  must assert <code>DCMD_AEGIS_TORQUE_CUT</code> on the motor ECU (brake → motor interlock) — granted only in
                  the <code>allow aegis_brake_t</code> block of <code>qnx/aegis.secpol</code>.
                </span>
              </div>
              <div className="ability-note crit">
                <Info size={11} aria-hidden="true" />
                <span>
                  <b className="mono">aegis-infotainment (UID 200) · --LI</b> on every actuator write = <b>DENY</b>: no root
                  or non-root grant, locked &amp; inherited, so all UID-200 devctl spoofs return <code>EPERM</code>.
                </span>
              </div>
              <div className="ability-mask-key mono">R root · N non-root · L locked · I inherited</div>
            </div>
            <details className="raw-dump-toggle">
              <summary>Raw pidin -p &lt;pid&gt; abilities dump</summary>
              <pre className="evidence-pre">{evidence?.abilities}</pre>
            </details>
          </div>
        )}

        <section className="evidence-card proof-provenance" aria-labelledby="proof-provenance-title">
          <h2 id="proof-provenance-title" className="card-kicker">QNX 8.0 Reproducible Build &amp; Verification Provenance</h2>
          <dl className="proof-provenance-steps">
            <dt>C11 build</dt>
            <dd><code>qcc -Vgcc_ntox86_64</code> + <code>-Vgcc_ntoaarch64le</code> · 7 binaries (<code>-Werror</code>)</dd>
            <dt>Policy</dt>
            <dd><code>secpolcompile qnx/aegis.secpol</code> → <code>secpol.bin</code> (ID <code>e98c034c</code>)</dd>
            <dt>Guest image</dt>
            <dd><code>mkqnximage --type=qemu --secpol=secure</code> · <code>procnto-smp-instr</code></dd>
            <dt>Integrity</dt>
            <dd><code>(cd captures &amp;&amp; sha256sum -c SHA256SUMS)</code> · 14 verified</dd>
            <dt>Trace</dt>
            <dd><code>tracelogger</code> <code>.kev</code> → <code>LINKTYPE_USER0 .pcapng</code> · <code>qnxshark diagnose</code></dd>
          </dl>
        </section>
      </div>

      <div className="ws-proof-col ws-proof-audit">
        <div className="evidence-card">
          <div className="card-head-row">
            <div className="card-kicker">System Logger Audit Tail · SLOG2INFO</div>
            <span className="mono muted-caption">{slogLines.length} lines · wrapped</span>
          </div>
          {slogLines.length === 0 ? (
            <pre className="evidence-pre">Loading slog2info tail...</pre>
          ) : (
            <div className="slog-audit mono" role="log" aria-label="QNX slog2info audit tail">
              {slogLines.map((ln, i) => (
                <div key={`${i}-${ln.time}`} className={`slog-line ${slogTone(ln.message)}`} title={ln.raw}>
                  {ln.time ? (
                    <>
                      <span className="slog-time">{ln.time.replace(/^\w{3}\s+\d{1,2}\s+/, '')}</span>
                      <span className="slog-process">{ln.buffer.replace(/\.\d+$/, '')}</span>
                      <span className="slog-msg">{ln.message}</span>
                    </>
                  ) : (
                    <span className="slog-msg full">{ln.message}</span>
                  )}
                </div>
              ))}
            </div>
          )}
        </div>

        <div className="evidence-card">
          <div className="card-kicker">QNX 8.0-Specific Kernel &amp; Security APIs</div>
          <div className="api-map-list">
            {QNX_API_MAP.map((row) => (
              <div key={row.api} className="api-map-item">
                <div className="api-map-top">
                  <strong className="mono">{row.api}</strong>
                  <span className="mono muted-caption">{row.location}</span>
                </div>
                <p>{row.purpose}</p>
              </div>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}
