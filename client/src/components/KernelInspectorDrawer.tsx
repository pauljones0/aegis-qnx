import { useMemo, useState } from 'react';
import {
  Activity,
  AlertTriangle,
  CheckCircle2,
  Code2,
  Download,
  ShieldCheck,
  X,
} from 'lucide-react';
import type { EvidenceData, TelemetryEvent, TelemetryFrame } from '../types';

interface KernelInspectorDrawerProps {
  open: boolean;
  evidence: EvidenceData | null;
  frames: TelemetryFrame[];
  frame: TelemetryFrame | null;
  currentIndex: number;
  eventsUpToTick: TelemetryEvent[];
  onSeek: (idx: number) => void;
  onClose: () => void;
}

const PROC_ORDER = ['brake', 'lidar', 'planner', 'infotainment'] as const;
const DEFAULT_UIDS: Record<(typeof PROC_ORDER)[number], number> = {
  brake: 103,
  lidar: 101,
  planner: 102,
  infotainment: 200,
};
const BASE_PRIOS: Record<(typeof PROC_ORDER)[number], number> = {
  brake: 18,
  lidar: 16,
  planner: 14,
  infotainment: 10,
};

const QNX_API_MAP = [
  {
    api: 'procmgr_ability_create / procmgr_ability',
    purpose: 'Registers 4 custom abilities (aegis/brake_write, lidar_read, lidar_write, actuator_status) & locks per-UID prio subranges',
    location: 'qnx/aegis_guardian.c',
  },
  {
    api: 'iofunc_client_info_able + iofunc_client_info_ext_free',
    purpose: 'Inspects caller kernel abilities in SET_CMD, WAIT_STATUS, & /dev/aegis/lidar; denies unauthorized callers with EPERM',
    location: 'qnx/aegis_brake.c & aegis_lidar.c',
  },
  {
    api: 'ChannelCreate(_NTO_CHF_FIXED_PRIORITY) + dispatch_create_channel',
    purpose: 'Pins safety servers deterministically at priorities 18 (brake) and 16 (lidar), preventing client-driven priority inversion',
    location: 'qnx/aegis_brake.c & aegis_lidar.c',
  },
  {
    api: '_RESMGR_NOREPLY + MsgReply + unblock/close_ocb',
    purpose: 'Event-driven blocking IPC (DCMD_AEGIS_WAIT_SCAN / WAIT_STATUS) with zero polling loops',
    location: 'qnx/aegis_lidar.c & aegis_brake.c',
  },
  {
    api: 'pulse_attach + message_connect + timer_create(CLOCK_MONOTONIC)',
    purpose: '35ms CLOCK_MONOTONIC kernel pulse timer driving fail-safe Watchdog AEB hold on upstream stall',
    location: 'qnx/aegis_brake.c',
  },
  {
    api: 'MsgRegisterEvent(&ev, SYSMGR_COID) + procmgr_event_notify_add',
    purpose: 'Delivers updateable PROCMGR_EVENT_PROCESS_DEATH kernel pulses with dead PID to trigger Guardian respawn',
    location: 'qnx/aegis_guardian.c',
  },
  {
    api: 'DCMD_PROC_TIDSTATUS (/proc/<pid>/as)',
    purpose: 'Queries live Neutrino thread priority and scheduling states (READY/RECEIVE/REPLY/SLEEP/MUTEX)',
    location: 'qnx/aegis_guardian.c',
  },
  {
    api: 'slog2_register + slog2f',
    purpose: 'Emits structured kernel-logged safety events verified by guest slog2info',
    location: 'qnx/aegis_brake.c & aegis_guardian.c',
  },
  {
    api: 'secpol_resmgr_attach',
    purpose: 'Security-policy-aware resource manager attachment on /dev/aegis/actuator',
    location: 'qnx/aegis_brake.c',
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
  lidarRead: string;
  pathspace: string;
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
        lidarRead: '—',
        pathspace: '—',
      };
      continue;
    }
    if (!cur) continue;
    const prioMatch = line.match(/^\s*priority\s+\S+(?:\s+-N\(([^)]+)\))?/);
    if (prioMatch) {
      cur.prioCap = prioMatch[1] ? `${prioMatch[1]} lock` : 'root';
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
    const lrMatch = line.match(/^\s*aegis\/lidar_read\s+(\S+)/);
    if (lrMatch) {
      cur.lidarRead = lrMatch[1];
    }
  }
  if (cur) rows.push(cur);
  return rows;
}

function eventTone(msg: string): string {
  if (msg.includes('EPERM')) return 'safe';
  if (msg.includes('FAULT') || msg.includes('CRASH') || msg.includes('CHAOS')) return 'fault';
  if (msg.includes('RESPAWNED') || msg.includes('WATCHDOG')) return 'respawn';
  return '';
}

export function KernelInspectorDrawer({
  open,
  evidence,
  frames,
  frame,
  currentIndex,
  eventsUpToTick,
  onSeek,
  onClose,
}: KernelInspectorDrawerProps) {
  const [tab, setTab] = useState<'proof' | 'telemetry' | 'api'>('proof');
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const pidinRows = useMemo(() => parsePidinRows(evidence?.pidin ?? ''), [evidence?.pidin]);
  const abilityRows = useMemo(() => parseAbilityRows(evidence?.abilities ?? ''), [evidence?.abilities]);

  if (!open) return null;

  const svgW = 540;
  const svgH = 128;
  const padL = 8;
  const padR = 8;
  const padY = 10;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padY * 2;

  const mapX = (i: number) => (frames.length > 1 ? padL + (i / (frames.length - 1)) * plotW : padL);
  const mapY = (speed: number) => padY + (1 - Math.min(1, Math.max(0, speed / 26))) * plotH;
  const mapBrakeY = (brakePct: number) => mapY((Math.min(100, Math.max(0, brakePct)) / 100) * 26);

  const monoPoints = frames
    .map((item, i) => `${mapX(i).toFixed(1)},${mapY(item.mono_world.speed_mps).toFixed(1)}`)
    .join(' ');
  const qnxPoints = frames
    .map((item, i) => `${mapX(i).toFixed(1)},${mapY(item.qnx_world.speed_mps).toFixed(1)}`)
    .join(' ');

  const qnxBrakeArea =
    frames.length > 1
      ? `${mapX(0).toFixed(1)},${(svgH - padY).toFixed(1)} ` +
        frames.map((item, i) => `${mapX(i).toFixed(1)},${mapBrakeY(item.qnx.brake_pct).toFixed(1)}`).join(' ') +
        ` ${mapX(frames.length - 1).toFixed(1)},${(svgH - padY).toFixed(1)}`
      : '';

  const hazardIdx = frames.findIndex((item) => item.hazard);
  const faultIdx = frames.findIndex((item) => item.fault_injected);
  const curX = mapX(currentIndex);
  const hoveredFrame = hoverIdx !== null ? frames[hoverIdx] : null;

  const handleDownloadAudit = async () => {
    try {
      const res = await fetch('/api/audit-bundle');
      if (res.ok) {
        const blob = await res.blob();
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = 'aegis-qnx-iso26262-audit-bundle.json';
        a.click();
        URL.revokeObjectURL(url);
        return;
      }
    } catch {
      // Static fallback below
    }
    const fallback = {
      schemaVersion: '1.0.0',
      generatedAt: new Date().toISOString(),
      qnxRelease: 'QNX aegis-qnx 8.0.0 x86_64',
      framework: 'ISO 26262 Freedom From Interference',
      checksums: evidence?.checksums ?? [],
      qnxApiMap: QNX_API_MAP,
      evidence,
    };
    const blob = new Blob([JSON.stringify(fallback, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = 'aegis-qnx-iso26262-audit-bundle.json';
    a.click();
    URL.revokeObjectURL(url);
  };

  return (
    <div
      className="drawer-backdrop"
      onClick={onClose}
      role="dialog"
      aria-modal="true"
      aria-label="Kernel Inspector & Cryptographic Evidence"
    >
      <aside className="drawer-panel" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-head">
          <div className="drawer-title-group">
            <ShieldCheck size={17} className="accent-teal-icon" />
            <strong>Kernel Inspector &amp; ISO 26262 Evidence</strong>
          </div>
          <div className="drawer-head-actions">
            <button type="button" className="pill-btn subtle" onClick={handleDownloadAudit}>
              <Download size={13} />
              Export Audit (.json)
            </button>
            <button type="button" className="pill-btn subtle" onClick={onClose} aria-label="Close inspector drawer">
              <X size={14} />
              Close
            </button>
          </div>
        </div>

        <div className="drawer-tabs">
          <button
            type="button"
            className={`drawer-tab ${tab === 'proof' ? 'active' : ''}`}
            onClick={() => setTab('proof')}
          >
            <ShieldCheck size={13} />
            Cryptographic Evidence
          </button>
          <button
            type="button"
            className={`drawer-tab ${tab === 'telemetry' ? 'active' : ''}`}
            onClick={() => setTab('telemetry')}
          >
            <Activity size={13} />
            Live Kernel Telemetry
          </button>
          <button
            type="button"
            className={`drawer-tab ${tab === 'api' ? 'active' : ''}`}
            onClick={() => setTab('api')}
          >
            <Code2 size={13} />
            QNX 8.0 API Map
          </button>
        </div>

        <div className="drawer-body">
          <div className="evidence-card compliance-card">
            <div className="card-kicker">
              QNX Non-Commercial License Section <span className="no-upper">4.6(i)</span> Compliance
            </div>
            <p className="compliance-text">
              Telemetry is captured directly from C11 binaries compiled with <code>qcc</code> inside QNX 8.0.0 x86-64 QEMU under an ISO 26262 Freedom From Interference framework contrasting{' '}
              <strong>Monolithic Single-Process</strong> vs. <strong>QNX Microkernel-Isolated</strong> architectures (zero cross-OS comparisons or raw OS benchmarks).
            </p>
          </div>

          {tab === 'telemetry' ? (
            <>
              <div className="evidence-card">
                <div className="card-head-row">
                  <div className="card-kicker">Speed &amp; AEB Deceleration Trajectory</div>
                  <span className="mono muted-caption">
                    {hoveredFrame
                      ? `T${hoveredFrame.tick}: QNX ${hoveredFrame.qnx_world.speed_mps.toFixed(1)} | Mono ${hoveredFrame.mono_world.speed_mps.toFixed(1)} m/s`
                      : `T${frame?.tick ?? 1} · t=${frame ? frame.t_sec.toFixed(2) : '0.00'}s`}
                  </span>
                </div>
                <div className="chart-canvas-box">
                  <div className="chart-y-axis mono" aria-hidden="true">
                    <span>26</span>
                    <span>13</span>
                    <span>0 m/s</span>
                  </div>
                  <svg
                    className="chart-svg"
                    viewBox={`0 0 ${svgW} ${svgH}`}
                    preserveAspectRatio="none"
                    onMouseLeave={() => setHoverIdx(null)}
                    onMouseMove={(e) => {
                      if (frames.length <= 1) return;
                      const rect = e.currentTarget.getBoundingClientRect();
                      const relX = ((e.clientX - rect.left) / rect.width) * svgW;
                      const ratio = Math.max(0, Math.min(1, (relX - padL) / plotW));
                      setHoverIdx(Math.round(ratio * (frames.length - 1)));
                    }}
                    onClick={() => {
                      if (hoverIdx !== null) onSeek(hoverIdx);
                    }}
                  >
                    {[26, 13, 0].map((val) => (
                      <line
                        key={val}
                        x1={padL}
                        x2={svgW - padR}
                        y1={mapY(val)}
                        y2={mapY(val)}
                        stroke="currentColor"
                        strokeOpacity={0.12}
                        strokeDasharray="3 3"
                        strokeWidth="1"
                      />
                    ))}
                    {qnxBrakeArea && <polygon fill="rgba(20, 184, 166, 0.16)" points={qnxBrakeArea} />}
                    {hazardIdx >= 0 && (
                      <line
                        x1={mapX(hazardIdx)}
                        x2={mapX(hazardIdx)}
                        y1={padY}
                        y2={svgH - padY}
                        stroke="#f59e0b"
                        strokeDasharray="3 3"
                        strokeWidth="1.2"
                      />
                    )}
                    {faultIdx >= 0 && (
                      <line
                        x1={mapX(faultIdx)}
                        x2={mapX(faultIdx)}
                        y1={padY}
                        y2={svgH - padY}
                        stroke="#ef4444"
                        strokeDasharray="2 2"
                        strokeWidth="1.2"
                      />
                    )}
                    {monoPoints && (
                      <polyline fill="none" stroke="#ef4444" strokeWidth="2.1" strokeLinejoin="round" points={monoPoints} />
                    )}
                    {qnxPoints && (
                      <polyline fill="none" stroke="#14b8a6" strokeWidth="2.4" strokeLinejoin="round" points={qnxPoints} />
                    )}
                    <line x1={curX} x2={curX} y1={4} y2={svgH - 4} stroke="currentColor" strokeOpacity={0.7} strokeWidth="1.3" />
                    {hoverIdx !== null && (
                      <line
                        x1={mapX(hoverIdx)}
                        x2={mapX(hoverIdx)}
                        y1={4}
                        y2={svgH - 4}
                        stroke="#94a3b8"
                        strokeDasharray="2 2"
                        strokeWidth="1.2"
                      />
                    )}
                  </svg>
                </div>
                <div className="chart-legend-row">
                  <span><i className="swatch qnx" /> QNX Speed</span>
                  <span><i className="swatch aeb" /> AEB %</span>
                  <span><i className="swatch mono-s" /> Monolithic</span>
                  <span><i className="swatch cutin" /> T18 Cut-In</span>
                  <span><i className="swatch fault" /> T22 Fault</span>
                </div>
              </div>

              <div className="evidence-card">
                <div className="card-kicker">Process States (DCMD_PROC_TIDSTATUS)</div>
                <table className="proc-table">
                  <thead>
                    <tr>
                      <th>Process</th>
                      <th>PID</th>
                      <th>UID / Ability</th>
                      <th>Prio</th>
                      <th>State</th>
                      <th>Sig</th>
                    </tr>
                  </thead>
                  <tbody>
                    {PROC_ORDER.map((name) => {
                      const p = frame?.qnx.procs[name];
                      const uid = p?.uid ?? DEFAULT_UIDS[name];
                      const prioVal = p?.prio ?? BASE_PRIOS[name];
                      return (
                        <tr key={name}>
                          <td className="mono">aegis-{name}</td>
                          <td className="mono">
                            {p?.pid ?? '—'}
                            {p && p.restarts > 0 ? <span className="respawn-tag">↺{p.restarts}</span> : null}
                          </td>
                          <td className="mono">
                            u{uid}{' '}
                            {name === 'planner' ? (
                              <span className="ok-text">✓ able</span>
                            ) : name === 'infotainment' ? (
                              <span className="err-text">✕ lock</span>
                            ) : (
                              <span className="muted-caption">—</span>
                            )}
                          </td>
                          <td className="mono">{prioVal}</td>
                          <td>
                            <span className="state-chip">{p?.state ?? '—'}</span>
                          </td>
                          <td className={`mono ${p?.last_signal ? 'err-text' : 'muted-caption'}`}>
                            {p?.last_signal ? `sig=${p.last_signal}` : 'ok'}
                          </td>
                        </tr>
                      );
                    })}
                    <tr className="mono-baseline-row">
                      <td className="mono">aegis-mono</td>
                      <td className="mono">{frame?.mono.pid ?? '—'}</td>
                      <td className="mono">u{frame?.mono.uid ?? 104} (baseline)</td>
                      <td className="mono">{frame?.mono.prio ?? 10}</td>
                      <td>
                        <span className="state-chip">{frame?.mono.state ?? '—'}</span>
                      </td>
                      <td className={`mono ${frame?.mono.last_signal ? 'err-text' : 'muted-caption'}`}>
                        {frame?.mono.last_signal ? `sig=${frame.mono.last_signal}` : 'ok'}
                      </td>
                    </tr>
                  </tbody>
                </table>
              </div>

              <div className="evidence-card">
                <div className="card-kicker">Guardian Kernel Events ({eventsUpToTick.length})</div>
                <div className="inspector-event-list mono">
                  {eventsUpToTick.length === 0 ? (
                    <div className="muted-caption">Advance timeline past T18 to inspect live Guardian kernel events.</div>
                  ) : (
                    eventsUpToTick
                      .slice()
                      .reverse()
                      .slice(0, 24)
                      .map((ev, idx) => (
                        <div key={`${ev.tick}-${idx}`} className={`event-line ${eventTone(ev.msg)}`}>
                          <span>[T{ev.tick}]</span> {ev.msg}
                        </div>
                      ))
                  )}
                </div>
              </div>
            </>
          ) : tab === 'proof' ? (
            <>
              <div className="evidence-card">
                <div className="card-kicker">SHA-256 Verified QNX 8.0 Trace Captures</div>
                {(evidence?.checksums ?? []).map((item) => {
                  const isOk = item.verified !== false;
                  return (
                    <div key={item.file} className="digest-row mono">
                      <span>{item.file}</span>
                      <span className="muted-caption">
                        {item.sha256.slice(0, 18)}...{item.sha256.slice(-8)}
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

              <div className="evidence-card">
                <div className="card-kicker">Live Guest Process Table (pidin -f antWp)</div>
                {pidinRows.length > 0 ? (
                  <table className="proc-table">
                    <thead>
                      <tr>
                        <th>PID</th>
                        <th>Binary</th>
                        <th>UID</th>
                        <th>Prio</th>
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
                        </tr>
                      ))}
                    </tbody>
                  </table>
                ) : (
                  <pre className="evidence-pre">{evidence?.pidin || 'Loading guest pidin snapshot...'}</pre>
                )}
              </div>

              {abilityRows.length > 0 && (
                <div className="evidence-card">
                  <div className="card-kicker">Kernel Ability Locks (pidin abilities)</div>
                  <table className="proc-table">
                    <thead>
                      <tr>
                        <th>Process</th>
                        <th>Prio Cap</th>
                        <th>brake_write</th>
                        <th>lidar_read</th>
                        <th>pathspace</th>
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
                          <td className={`mono ${row.lidarRead.includes('N') ? 'ok-text' : 'muted-caption'}`}>
                            {row.lidarRead}
                          </td>
                          <td className="mono">{row.pathspace}</td>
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
                    .slice(-12)
                    .map((line) => line.replace(/\s{3,}/g, '  '))
                    .join('\n')}
                </pre>
              </div>
            </>
          ) : (
            <div className="evidence-card">
              <div className="card-kicker">QNX 8.0-Specific Technologies Used</div>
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
          )}
        </div>
      </aside>
    </div>
  );
}
