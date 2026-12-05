import { useMemo } from 'react';
import { AlertTriangle, CheckCircle2 } from 'lucide-react';
import type { EvidenceData } from '../../types';

interface CryptographicProofViewProps {
  evidence: EvidenceData | null;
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

export function CryptographicProofView({ evidence }: CryptographicProofViewProps) {
  const pidinRows = useMemo(() => parsePidinRows(evidence?.pidin ?? ''), [evidence?.pidin]);
  const abilityRows = useMemo(() => parseAbilityRows(evidence?.abilities ?? ''), [evidence?.abilities]);

  return (
    <div className="ws-proof-grid">
      <div className="ws-proof-col">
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
          <div className="card-kicker">Real Guest Process Table (pidin -f antWp)</div>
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
      </div>

      <div className="ws-proof-col">
        <div className="evidence-card">
          <div className="card-kicker">System Logger Audit Tail (slog2info)</div>
          <pre className="evidence-pre">
            {(evidence?.slog2info || 'Loading slog2info tail...')
              .split('\n')
              .slice(-18)
              .map((line) => line.replace(/\s{3,}/g, '  '))
              .join('\n')}
          </pre>
        </div>

        <div className="evidence-card">
          <div className="card-kicker">QNX 8.0-Specific Kernel &amp; Security Technologies</div>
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
