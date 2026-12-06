import { useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Download,
  FileCode2,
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
    purpose: 'Parses native QNX 8.0 kernel trace binaries (.kev) & exports Wireshark .pcapng with custom qnx_ipc.lua dissector',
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

  const handleModePick = (m: TargetConnectionMode) => {
    setAttachMode(m);
    if (m === 'qconn') setPort('8000');
    else if (m === 'ssh_tracelogger') setPort('2222');
    else if (m === 'qemu' || m === 'tcp_guardian') setPort('9101');
  };

  const handleAttach = async () => {
    setErrMsg('');
    setBusyMsg(`Attaching (${attachMode})…`);
    try {
      const res = await onConnectTarget({
        mode: attachMode,
        host,
        port: Number(port) || 9101,
        user,
      });
      setBusyMsg(`Attached cleanly: ${res.transport}`);
    } catch (e) {
      setBusyMsg('');
      setErrMsg(e instanceof Error ? e.message : 'Attach failed');
    }
  };

  const handlePull = async () => {
    setErrMsg('');
    setBusyMsg('Recording 2s live tracelogger .kev from QNX target…');
    try {
      const count = await onPullLiveKev(2);
      setBusyMsg(`Loaded ${count.toLocaleString()} live .kev events into Dissector.`);
    } catch (e) {
      setBusyMsg('');
      setErrMsg(e instanceof Error ? e.message : 'Live .kev pull failed');
    }
  };

  const handleFiles = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file) return;
    setErrMsg('');
    setBusyMsg(`Parsing ${file.name}…`);
    try {
      const msg = await onImportTraceFile(file);
      setBusyMsg(msg);
    } catch (e) {
      setBusyMsg('');
      setErrMsg(e instanceof Error ? e.message : 'Trace file parse error');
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
                  disabled={disabledLive}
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
                <input type="text" value={host} onChange={(e) => setHost(e.target.value)} />
              </label>
              <label className="target-input-lbl mono">
                Port
                <input type="number" value={port} onChange={(e) => setPort(e.target.value)} style={{ width: 82 }} />
              </label>
              {attachMode === 'ssh_tracelogger' && (
                <label className="target-input-lbl mono">
                  User
                  <input type="text" value={user} onChange={(e) => setUser(e.target.value)} style={{ width: 82 }} />
                </label>
              )}
              <button type="button" className="ws-inject-btn" onClick={() => void handleAttach()}>
                <PlugZap size={12} />
                <span>Attach Target</span>
              </button>
              {attachMode !== 'qconn' && (
                <button type="button" className="pill-btn subtle" onClick={() => void handlePull()}>
                  <RefreshCw size={12} />
                  <span>Pull 2s .kev</span>
                </button>
              )}
            </div>
          )}

          {attachMode === 'offline' && (
            <div className="target-form-row">
              <button type="button" className="pill-btn subtle" onClick={() => void handleAttach()}>
                Interactive Sandbox (Calibrated)
              </button>
            </div>
          )}

          {/* Browser Offline .kev / .pcapng Dropzone */}
          <div
            className={`kev-dropzone ${dropHover ? 'hover' : ''}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDropHover(true);
            }}
            onDragLeave={() => setDropHover(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDropHover(false);
              void handleFiles(e.dataTransfer.files);
            }}
            onClick={() => fileInputRef.current?.click()}
          >
            <Upload size={14} />
            <span>
              Drop any QNX <code>tracelogger</code> <strong>.kev</strong> or Wireshark <strong>.pcapng</strong> here (100% browser-local) · Active:{' '}
              <strong className="mono">{traceSourceLabel}</strong>
            </span>
            <input
              ref={fileInputRef}
              type="file"
              accept=".kev,.pcapng,.pcap"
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
              <span>Export .pcapng (Wireshark)</span>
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
            <div className={`mono target-feedback ${errMsg ? 'err-text' : 'ok-text'}`}>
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
            <div className="card-kicker">Kernel Ability Locks (pidin abilities · 6 Custom Abilities)</div>
            <table className="proc-table">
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
                {abilityRows.map((row) => (
                  <tr key={row.name}>
                    <td className="mono">{row.name}</td>
                    <td className="mono">{row.prioCap}</td>
                    <td className={`mono ${row.brakeWrite.includes('N') ? 'ok-text' : 'err-text'}`}>
                      {row.brakeWrite}
                    </td>
                    <td className={`mono ${row.motorWrite.includes('N') ? 'ok-text' : 'err-text'}`}>
                      {row.motorWrite}
                    </td>
                    <td className={`mono ${row.lidarRead.includes('N') ? 'ok-text' : 'muted-caption'}`}>
                      {row.lidarRead}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
            <details className="raw-dump-toggle">
              <summary>Raw pidin -p &lt;pid&gt; abilities dump</summary>
              <pre className="evidence-pre">{evidence?.abilities}</pre>
            </details>
          </div>
        )}

        <div className="evidence-card">
          <div className="card-kicker">System Logger Audit Tail (slog2info)</div>
          <pre className="evidence-pre">
            {(evidence?.slog2info || 'Loading slog2info tail...')
              .split('\n')
              .slice(-14)
              .map((line) => line.replace(/\s{3,}/g, '  '))
              .join('\n')}
          </pre>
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
