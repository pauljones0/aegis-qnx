import type { TelemetryEvent, TelemetryFrame } from '../types';

interface TelemetryDockProps {
  frames: TelemetryFrame[];
  frame: TelemetryFrame | null;
  currentIndex: number;
  eventsUpToTick: TelemetryEvent[];
  onSeek: (idx: number) => void;
}

const PROC_ORDER = ['brake', 'lidar', 'planner', 'infotainment'] as const;
const BASE_PRIOS: Record<(typeof PROC_ORDER)[number], number> = {
  brake: 18,
  lidar: 16,
  planner: 14,
  infotainment: 10,
};

function eventClass(msg: string): string {
  if (msg.includes('FAULT') || msg.includes('CRASH') || msg.includes('EPERM') || msg.includes('CHAOS')) {
    return msg.includes('EPERM') ? 'safe' : 'fault';
  }
  if (msg.includes('RESPAWNED') || msg.includes('Watchdog')) {
    return 'respawn';
  }
  return '';
}

export function TelemetryDock({
  frames,
  frame,
  currentIndex,
  eventsUpToTick,
  onSeek,
}: TelemetryDockProps) {
  const f = frame;
  const maxIdx = Math.max(0, frames.length - 1);

  // Build SVG speed curves across all available frames
  const svgW = 420;
  const svgH = 114;
  const padX = 10;
  const padY = 10;
  const plotW = svgW - padX * 2;
  const plotH = svgH - padY * 2;

  const mapX = (i: number) =>
    frames.length > 1 ? padX + (i / (frames.length - 1)) * plotW : padX;
  const mapY = (speed: number) => padY + (1 - Math.min(1, Math.max(0, speed / 28))) * plotH;

  const monoPoints = frames.map((item, i) => `${mapX(i).toFixed(1)},${mapY(item.mono_world.speed_mps).toFixed(1)}`).join(' ');
  const qnxPoints = frames.map((item, i) => `${mapX(i).toFixed(1)},${mapY(item.qnx_world.speed_mps).toFixed(1)}`).join(' ');

  const hazardIdx = frames.findIndex((item) => item.hazard);
  const faultIdx = frames.findIndex((item) => item.fault_injected);
  const curX = mapX(currentIndex);

  return (
    <footer className="telemetry-dock">
      {/* COLUMN 1: QNX PROCESS MATRIX (DCMD_PROC_TIDSTATUS) */}
      <div className="dock-col">
        <div className="dock-heading">
          <span>QNX Process Matrix · DCMD_PROC_TIDSTATUS</span>
          <span className="mono" style={{ color: 'var(--accent-ipc)' }}>
            tick {f?.tick ?? 0}
          </span>
        </div>
        <table className="proc-table">
          <thead>
            <tr>
              <th>Process</th>
              <th>PID</th>
              <th>Prio</th>
              <th>State</th>
              <th>Lifecycle</th>
            </tr>
          </thead>
          <tbody>
            {PROC_ORDER.map((name) => {
              const p = f?.qnx.procs[name];
              const stateLower = (p?.state ?? 'READY').toLowerCase();
              const inherited = p && p.prio > BASE_PRIOS[name];
              return (
                <tr key={name}>
                  <td className="mono">aegis-{name}</td>
                  <td className="mono">
                    {p?.pid ?? '—'}
                    {p && p.restarts > 0 ? <span className="respawn-tag">↺{p.restarts}</span> : null}
                  </td>
                  <td className="mono">
                    {p?.prio ?? BASE_PRIOS[name]}
                    {inherited ? (
                      <span style={{ color: 'var(--accent-ipc)', marginLeft: 4, fontSize: 10 }}>PI</span>
                    ) : null}
                  </td>
                  <td>
                    <span className={`state-pill mono ${stateLower}`}>{p?.state ?? '—'}</span>
                  </td>
                  <td className="mono" style={{ color: p?.last_signal ? '#fca5a5' : 'var(--text-muted)' }}>
                    {p?.last_signal ? `sig=${p.last_signal}` : name === 'infotainment' ? 'uid=200' : 'uid=0'}
                  </td>
                </tr>
              );
            })}
            <tr>
              <td className="mono" style={{ color: 'var(--text-muted)' }}>
                aegis-mono
              </td>
              <td className="mono">{f?.mono.pid ?? '—'}</td>
              <td className="mono">{f?.mono.prio ?? 9}</td>
              <td>
                <span className={`state-pill mono ${(f?.mono.state ?? 'ACTIVE').toLowerCase()}`}>
                  {f?.mono.state ?? '—'}
                </span>
              </td>
              <td className="mono" style={{ color: f?.mono.last_signal ? '#fca5a5' : 'var(--text-muted)' }}>
                {f?.mono.last_signal ? `sig=${f.mono.last_signal}` : 'baseline'}
              </td>
            </tr>
          </tbody>
        </table>
      </div>

      {/* COLUMN 2: DUAL DECELERATION CHART & SCRUBBER */}
      <div className="dock-col">
        <div className="dock-heading">
          <span>Speed & Braking Trajectory</span>
          <span className="mono">
            {f ? `t=${f.t_sec.toFixed(2)}s` : 't=0.00s'} · {frames.length} ticks
          </span>
        </div>
        <div className="chart-wrap">
          <svg className="chart-svg" viewBox={`0 0 ${svgW} ${svgH}`} preserveAspectRatio="none">
            {[0, 0.5, 1].map((g) => {
              const y = padY + g * plotH;
              return (
                <line
                  key={g}
                  x1={padX}
                  x2={svgW - padX}
                  y1={y}
                  y2={y}
                  stroke="#1e2c3d"
                  strokeDasharray="3 3"
                  strokeWidth="1"
                />
              );
            })}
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
              <polyline
                fill="none"
                stroke="#ef4444"
                strokeWidth="2.2"
                strokeLinejoin="round"
                points={monoPoints}
              />
            )}
            {qnxPoints && (
              <polyline
                fill="none"
                stroke="#00e5c8"
                strokeWidth="2.4"
                strokeLinejoin="round"
                points={qnxPoints}
              />
            )}
            <line
              x1={curX}
              x2={curX}
              y1={4}
              y2={svgH - 4}
              stroke="#e2e8f0"
              strokeWidth="1.4"
            />
          </svg>

          <div className="scrubber-row">
            <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              T{f?.tick ?? 1}
            </span>
            <input
              type="range"
              className="scrubber-range"
              aria-label="Simulation timeline scrubber"
              min={0}
              max={maxIdx}
              value={Math.min(currentIndex, maxIdx)}
              onChange={(e) => onSeek(Number(e.target.value))}
            />
            <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              T{frames[maxIdx]?.tick ?? maxIdx + 1}
            </span>
          </div>

          <div className="milestone-row">
            <span className="milestone-dot">
              <i style={{ width: 8, height: 8, borderRadius: 2, background: '#00e5c8', display: 'inline-block' }} />
              QNX Speed
            </span>
            <span className="milestone-dot">
              <i style={{ width: 8, height: 8, borderRadius: 2, background: '#ef4444', display: 'inline-block' }} />
              Mono Speed
            </span>
            <span className="milestone-dot">
              <i style={{ width: 8, height: 8, borderRadius: 2, background: '#f59e0b', display: 'inline-block' }} />
              T18 Cut-In
            </span>
            <span className="milestone-dot">T22 Fault Injection</span>
          </div>
        </div>
      </div>

      {/* COLUMN 3: KERNEL EVENT STREAM & SECURITY COUNTERS */}
      <div className="dock-col">
        <div className="dock-heading">
          <span>Guardian Events · PROCMGR / EPERM</span>
          <span className="mono" style={{ color: 'var(--accent-nominal)' }}>
            {eventsUpToTick.length} events
          </span>
        </div>

        <div className="counters-row">
          <div className="counter-card">
            <span>EPERM Blocks</span>
            <strong
              className="mono"
              style={{ color: (f?.qnx.rogue_blocks ?? 0) > 0 ? 'var(--accent-nominal)' : 'var(--text-primary)' }}
            >
              {f?.qnx.rogue_blocks ?? 0}
            </strong>
          </div>
          <div className="counter-card">
            <span>Respawns</span>
            <strong
              className="mono"
              style={{ color: (f?.qnx.respawn_count ?? 0) > 0 ? 'var(--accent-warn)' : 'var(--text-primary)' }}
            >
              {f?.qnx.respawn_count ?? 0}
            </strong>
          </div>
          <div className="counter-card">
            <span>Watchdog</span>
            <strong
              className="mono"
              style={{ color: f?.qnx.watchdog_tripped ? 'var(--accent-warn)' : 'var(--accent-nominal)' }}
            >
              {f?.qnx.watchdog_tripped ? 'HOLD 100%' : 'ARMED'}
            </strong>
          </div>
        </div>

        <div className="event-feed mono" role="log" aria-label="QNX guardian event feed">
          {eventsUpToTick.length === 0 ? (
            <div className="event-item" style={{ color: 'var(--text-muted)' }}>
              Awaiting QNX guardian lifecycle events...
            </div>
          ) : (
            eventsUpToTick
              .slice(-18)
              .reverse()
              .map((ev, idx) => (
                <div key={`${ev.tick}-${idx}`} className={`event-item ${eventClass(ev.msg)}`}>
                  <span style={{ color: 'var(--text-muted)' }}>[T{ev.tick}]</span> {ev.msg}
                </div>
              ))
          )}
        </div>
      </div>
    </footer>
  );
}
