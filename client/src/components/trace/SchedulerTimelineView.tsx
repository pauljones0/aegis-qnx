import { useState } from 'react';
import type { TelemetryFrame } from '../../types';

interface SchedulerTimelineViewProps {
  frames: TelemetryFrame[];
  frame: TelemetryFrame | null;
  currentIndex: number;
  onSeek: (idx: number) => void;
}

const TRACKS: Array<{
  key: 'brake' | 'lidar' | 'planner' | 'infotainment' | 'mono';
  label: string;
  prioLabel: string;
}> = [
  { key: 'brake', label: 'aegis-brake', prioLabel: 'p18 · u103' },
  { key: 'lidar', label: 'aegis-lidar', prioLabel: 'p16 · u101' },
  { key: 'planner', label: 'aegis-planner', prioLabel: 'p14 · u102' },
  { key: 'infotainment', label: 'aegis-infotainment', prioLabel: 'p10 lock [1-10] · u200' },
  { key: 'mono', label: 'aegis-mono', prioLabel: 'p10 baseline · u104' },
];

function colorForState(state: string): string {
  switch (state) {
    case 'READY':
      return '#38bdf8';
    case 'RECEIVE':
      return '#14b8a6';
    case 'REPLY':
      return '#22c55e';
    case 'SLEEP':
      return '#475569';
    case 'MUTEX':
    case 'STALLED':
      return '#f59e0b';
    case 'DEAD':
      return '#ef4444';
    default:
      return '#64748b';
  }
}

export function SchedulerTimelineView({
  frames,
  frame,
  currentIndex,
  onSeek,
}: SchedulerTimelineViewProps) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);

  const schedW = 860;
  const schedH = 192;
  const labelW = 196;
  const plotLeft = labelW + 8;
  const plotRight = schedW - 14;
  const schedPlotW = plotRight - plotLeft;

  const hovered = hoverIdx !== null ? frames[hoverIdx] ?? null : null;
  const displayFrame = hovered ?? frame;

  // Deceleration & Speed Chart
  const chartW = 860;
  const chartH = 168;
  const padL = 36;
  const padR = 14;
  const padTop = 22;
  const padBot = 12;
  const plotW = chartW - padL - padR;
  const plotH = chartH - padTop - padBot;

  const mapX = (i: number) => (frames.length > 1 ? padL + (i / (frames.length - 1)) * plotW : padL);
  const mapY = (speed: number) => padTop + (1 - Math.min(1, Math.max(0, speed / 26))) * plotH;
  const mapBrakeY = (brakePct: number) => mapY((Math.min(100, Math.max(0, brakePct)) / 100) * 26);

  const monoPoints = frames
    .map((item, i) => `${mapX(i).toFixed(1)},${mapY(item.mono_world.speed_mps).toFixed(1)}`)
    .join(' ');
  const qnxPoints = frames
    .map((item, i) => `${mapX(i).toFixed(1)},${mapY(item.qnx_world.speed_mps).toFixed(1)}`)
    .join(' ');
  const qnxBrakeArea =
    frames.length > 1
      ? `${padL},${mapY(0)} ${frames
          .map((item, i) => `${mapX(i).toFixed(1)},${mapBrakeY(item.qnx.brake_pct).toFixed(1)}`)
          .join(' ')} ${mapX(frames.length - 1).toFixed(1)},${mapY(0)}`
      : '';

  const curX = mapX(Math.min(currentIndex, Math.max(0, frames.length - 1)));
  const hazardIdx = frames.findIndex((item) => item.hazard);
  const faultIdx = frames.findIndex((item) => item.fault_injected);

  return (
    <div className="ws-sched-shell">
      {/* Top Track: QNX Fixed-Priority Thread State Matrix (DCMD_PROC_TIDSTATUS) */}
      <div className="evidence-card">
        <div className="card-head-row">
          <div className="card-kicker">
            Fixed-Priority Scheduler &amp; Thread State Matrix (<code>DCMD_PROC_TIDSTATUS</code>)
          </div>
          <span className="mono muted-caption">
            {displayFrame
              ? `T${displayFrame.tick} · brake ${displayFrame.qnx.procs.brake.state} · mono ${displayFrame.mono.state}`
              : 'No frames loaded'}
          </span>
        </div>

        <svg
          className="ws-sched-svg"
          viewBox={`0 0 ${schedW} ${schedH}`}
          onMouseLeave={() => setHoverIdx(null)}
          onMouseMove={(e) => {
            if (frames.length <= 1) return;
            const rect = e.currentTarget.getBoundingClientRect();
            const svgX = ((e.clientX - rect.left) / rect.width) * schedW;
            const ratio = Math.max(0, Math.min(1, (svgX - plotLeft) / schedPlotW));
            setHoverIdx(Math.round(ratio * (frames.length - 1)));
          }}
          onClick={() => {
            if (hoverIdx !== null) onSeek(hoverIdx);
          }}
        >
          {TRACKS.map((tr, rIdx) => {
            const y = 14 + rIdx * 32;
            const barH = 18;
            return (
              <g key={tr.key}>
                <text x={8} y={y + 9} className="sched-proc-name mono">{tr.label}</text>
                <text x={8} y={y + 20} className="sched-proc-sub mono">{tr.prioLabel}</text>
                {frames.map((fr, i) => {
                  const colW = schedPlotW / Math.max(1, frames.length);
                  const x = plotLeft + i * colW;
                  const state = tr.key === 'mono' ? fr.mono.state : fr.qnx.procs[tr.key].state;
                  const restarted =
                    tr.key !== 'mono' && i > 0 && fr.qnx.procs[tr.key].restarts > frames[i - 1].qnx.procs[tr.key].restarts;
                  const fill = colorForState(state);
                  return (
                    <g key={`${tr.key}-${fr.tick}`}>
                      <rect
                        x={x}
                        y={y + 2}
                        width={Math.max(1.5, colW - 0.8)}
                        height={barH}
                        rx={1.5}
                        fill={fill}
                        opacity={tr.key === 'infotainment' && state === 'SLEEP' ? 0.45 : 0.88}
                      />
                      {restarted && (
                        <circle cx={x + colW / 2} cy={y + 2 + barH / 2} r={4.5} fill="#ffffff" stroke="#0f172a" strokeWidth={1.2} />
                      )}
                    </g>
                  );
                })}
              </g>
            );
          })}

          {frames.length > 0 && (
            <>
              <line
                x1={plotLeft + (Math.min(currentIndex, frames.length - 1) / Math.max(1, frames.length - 1)) * schedPlotW}
                x2={plotLeft + (Math.min(currentIndex, frames.length - 1) / Math.max(1, frames.length - 1)) * schedPlotW}
                y1={8}
                y2={schedH - 18}
                stroke="#ffffff"
                strokeWidth={1.6}
                strokeOpacity={0.85}
              />
              {hoverIdx !== null && (
                <line
                  x1={plotLeft + (hoverIdx / Math.max(1, frames.length - 1)) * schedPlotW}
                  x2={plotLeft + (hoverIdx / Math.max(1, frames.length - 1)) * schedPlotW}
                  y1={8}
                  y2={schedH - 18}
                  stroke="#94a3b8"
                  strokeDasharray="3 3"
                  strokeWidth={1.2}
                />
              )}
            </>
          )}
          <text x={plotLeft} y={schedH - 3} className="sched-axis-lbl mono">T1 (0.05s)</text>
          <text x={plotRight} y={schedH - 3} textAnchor="end" className="sched-axis-lbl mono">
            T{frames[frames.length - 1]?.tick ?? 75} ({frames[frames.length - 1]?.t_sec.toFixed(2) ?? '3.75'}s)
          </text>
        </svg>

        <div className="chart-legend-row">
          <span><i className="swatch state-ready" /> READY (Active Compute)</span>
          <span><i className="swatch state-recv" /> RECEIVE (IPC Wait)</span>
          <span><i className="swatch state-reply" /> REPLY (Blocked Plan)</span>
          <span><i className="swatch state-sleep" /> SLEEP</span>
          <span><i className="swatch state-mutex" /> MUTEX / STALLED</span>
          <span><i className="swatch state-dead" /> DEAD / SIGKILL</span>
        </div>
      </div>

      {/* Bottom Track: Synchronized Velocity & AEB Deceleration Curves */}
      <div className="evidence-card">
        <div className="card-head-row">
          <div className="card-kicker">Velocity &amp; AEB Braking Trajectory (Click to Seek)</div>
          <span className="mono muted-caption">
            {displayFrame
              ? `T${displayFrame.tick} · QNX ${displayFrame.qnx_world.speed_mps.toFixed(1)} m/s (${displayFrame.qnx.brake_pct.toFixed(0)}% AEB) · Mono ${displayFrame.mono_world.speed_mps.toFixed(1)} m/s`
              : ''}
          </span>
        </div>
        <div className="ws-decel-box">
          <svg
            className="chart-svg"
            viewBox={`0 0 ${chartW} ${chartH}`}
            preserveAspectRatio="none"
            onMouseLeave={() => setHoverIdx(null)}
            onMouseMove={(e) => {
              if (frames.length <= 1) return;
              const rect = e.currentTarget.getBoundingClientRect();
              const relX = ((e.clientX - rect.left) / rect.width) * chartW;
              const ratio = Math.max(0, Math.min(1, (relX - padL) / plotW));
              setHoverIdx(Math.round(ratio * (frames.length - 1)));
            }}
            onClick={() => {
              if (hoverIdx !== null) onSeek(hoverIdx);
            }}
          >
            {[26, 13, 0].map((val) => (
              <g key={val}>
                <line
                  x1={padL}
                  x2={chartW - padR}
                  y1={mapY(val)}
                  y2={mapY(val)}
                  stroke="currentColor"
                  strokeOpacity={0.12}
                  strokeDasharray="3 3"
                  strokeWidth="1"
                />
                <text x={padL - 6} y={mapY(val) + 3} textAnchor="end" className="sched-axis-lbl mono">
                  {val}
                </text>
              </g>
            ))}
            {qnxBrakeArea && <polygon fill="rgba(20, 184, 166, 0.16)" points={qnxBrakeArea} />}
            {hazardIdx >= 0 && (
              <g>
                <line x1={mapX(hazardIdx)} x2={mapX(hazardIdx)} y1={padTop - 4} y2={chartH - padBot} stroke="#f59e0b" strokeDasharray="3 3" strokeWidth="1.2" />
                <text x={mapX(hazardIdx)} y={12} textAnchor="middle" className="sched-tag-amber mono">T18 Cut-In</text>
              </g>
            )}
            {faultIdx >= 0 && (
              <g>
                <line x1={mapX(faultIdx)} x2={mapX(faultIdx)} y1={padTop - 4} y2={chartH - padBot} stroke="#ef4444" strokeDasharray="2 2" strokeWidth="1.2" />
                <text x={mapX(faultIdx) + 6} y={12} className="sched-tag-coral mono">T22 Fault</text>
              </g>
            )}
            {monoPoints && <polyline fill="none" stroke="#ef4444" strokeWidth="2.1" strokeLinejoin="round" points={monoPoints} />}
            {qnxPoints && <polyline fill="none" stroke="#14b8a6" strokeWidth="2.4" strokeLinejoin="round" points={qnxPoints} />}
            <line x1={curX} x2={curX} y1={4} y2={chartH - 4} stroke="currentColor" strokeOpacity={0.75} strokeWidth="1.4" />
            {hoverIdx !== null && (
              <line x1={mapX(hoverIdx)} x2={mapX(hoverIdx)} y1={4} y2={chartH - 4} stroke="#94a3b8" strokeDasharray="2 2" strokeWidth="1.2" />
            )}
          </svg>
        </div>
        <div className="chart-legend-row">
          <span><i className="swatch qnx" /> QNX Speed (m/s)</span>
          <span><i className="swatch aeb" /> AEB Brake %</span>
          <span><i className="swatch mono-s" /> Monolithic Baseline</span>
          <span><i className="swatch cutin" /> T18 Cut-In</span>
          <span><i className="swatch fault" /> T22 Fault Injection</span>
        </div>
      </div>
    </div>
  );
}
