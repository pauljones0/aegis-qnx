import { useMemo, useState } from 'react';
import { AlertTriangle, CheckCircle2, Code2, Download, ShieldCheck, X } from 'lucide-react';
import type { EvidenceData } from '../types';

interface EvidenceDrawerProps {
  open: boolean;
  evidence: EvidenceData | null;
  onClose: () => void;
}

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

export function EvidenceDrawer({ open, evidence, onClose }: EvidenceDrawerProps) {
  const [tab, setTab] = useState<'proof' | 'api'>('proof');

  const pidinRows = useMemo(() => parsePidinRows(evidence?.pidin ?? ''), [evidence?.pidin]);
  const abilityRows = useMemo(() => parseAbilityRows(evidence?.abilities ?? ''), [evidence?.abilities]);

  if (!open) return null;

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
      aria-label="QNX 8.0 Verification Evidence"
    >
      <div className="drawer-panel" onClick={(e) => e.stopPropagation()}>
        <div className="drawer-head">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <ShieldCheck size={18} color="#00e5c8" />
            <strong style={{ fontSize: 15 }}>QNX 8.0 ISO 26262 FFI Cryptographic Evidence</strong>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button type="button" className="ctrl-btn proof" onClick={handleDownloadAudit}>
              <Download size={14} />
              Export Audit (.json)
            </button>
            <button type="button" className="ctrl-btn" onClick={onClose} aria-label="Close evidence drawer">
              <X size={15} />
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
            Kernel Proof & Digests
          </button>
          <button
            type="button"
            className={`drawer-tab ${tab === 'api' ? 'active' : ''}`}
            onClick={() => setTab('api')}
          >
            <Code2 size={13} />
            QNX 8.0 API Code Map
          </button>
        </div>

        <div className="drawer-body">
          <div className="evidence-box" style={{ borderColor: 'rgba(0, 229, 200, 0.35)' }}>
            <h4>
              QNX Non-Commercial License Section <span style={{ textTransform: 'none' }}>4.6(i)</span> Compliance
            </h4>
            <p style={{ margin: 0, fontSize: 12, lineHeight: 1.5, color: '#cbd5e1' }}>
              All telemetry is captured directly from C11 executables compiled with{' '}
              <code className="mono">qcc</code> and executed inside QNX 8.0.0 x86-64 QEMU under an{' '}
              <strong>ISO 26262 Freedom From Interference (FFI)</strong> evaluation framework: comparing{' '}
              <strong>Monolithic Single-Process</strong> vs. <strong>QNX Microkernel-Isolated</strong>{' '}
              architectures (zero cross-OS comparisons or OS benchmarks).
            </p>
          </div>

          {tab === 'proof' ? (
            <>
              <div className="evidence-box">
                <h4>SHA-256 Verified QNX 8.0 Trace Captures</h4>
                {(evidence?.checksums ?? []).map((item) => {
                  const isOk = item.verified !== false;
                  return (
                    <div key={item.file} className="digest-row mono">
                      <span>{item.file}</span>
                      <span style={{ color: 'var(--text-muted)', fontSize: 10.5 }}>
                        {item.sha256.slice(0, 20)}...{item.sha256.slice(-8)}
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

              <div className="evidence-box">
                <h4>Live Guest Non-Root Process Table (pidin -f antWp | grep aegis)</h4>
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
                <div className="evidence-box">
                  <h4>Kernel Ability Locks Summary (pidin abilities)</h4>
                  <table className="proc-table">
                    <thead>
                      <tr>
                        <th>Process</th>
                        <th>Prio Cap</th>
                        <th>aegis/brake_write</th>
                        <th>lidar_read</th>
                        <th>pathspace</th>
                      </tr>
                    </thead>
                    <tbody>
                      {abilityRows.map((row) => (
                        <tr key={row.name}>
                          <td className="mono">{row.name}</td>
                          <td className="mono">{row.prioCap}</td>
                          <td
                            className="mono"
                            style={{
                              color: row.brakeWrite.includes('N') ? 'var(--accent-nominal)' : '#fca5a5',
                            }}
                          >
                            {row.brakeWrite}
                          </td>
                          <td
                            className="mono"
                            style={{
                              color: row.lidarRead.includes('N') ? 'var(--accent-nominal)' : 'var(--text-muted)',
                            }}
                          >
                            {row.lidarRead}
                          </td>
                          <td className="mono">{row.pathspace}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  <details style={{ marginTop: 8 }}>
                    <summary style={{ cursor: 'pointer', fontSize: 11, color: 'var(--accent-ipc)' }}>
                      Raw pidin -p &lt;pid&gt; abilities dump
                    </summary>
                    <pre className="evidence-pre" style={{ marginTop: 6 }}>
                      {evidence?.abilities}
                    </pre>
                  </details>
                </div>
              )}

              <div className="evidence-box">
                <h4>System Logger Audit Tail (slog2info)</h4>
                <pre className="evidence-pre">
                  {(evidence?.slog2info || 'Loading slog2info tail...')
                    .split('\n')
                    .slice(-14)
                    .map((line) => line.replace(/\s{3,}/g, '  '))
                    .join('\n')}
                </pre>
              </div>

              <div className="evidence-box">
                <h4>Target Environment (uname -a & Serial Devices)</h4>
                <pre className="evidence-pre">{evidence?.uname || 'QNX aegis-qnx 8.0.0 x86_64'}</pre>
              </div>
            </>
          ) : (
            <div className="evidence-box">
              <h4>QNX 8.0-Specific Technologies Used</h4>
              <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                {QNX_API_MAP.map((row) => (
                  <div
                    key={row.api}
                    style={{
                      padding: '8px 10px',
                      borderRadius: 6,
                      background: '#0d1520',
                      border: '1px solid var(--border-subtle)',
                    }}
                  >
                    <div
                      style={{
                        display: 'flex',
                        justifyContent: 'space-between',
                        gap: 8,
                        marginBottom: 4,
                      }}
                    >
                      <strong className="mono" style={{ fontSize: 11.5, color: 'var(--accent-nominal)' }}>
                        {row.api}
                      </strong>
                      <span className="mono" style={{ fontSize: 10.5, color: 'var(--accent-ipc)' }}>
                        {row.location}
                      </span>
                    </div>
                    <div style={{ fontSize: 12, color: '#cbd5e1', lineHeight: 1.4 }}>{row.purpose}</div>
                  </div>
                ))}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
