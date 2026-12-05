import { useState } from 'react';
import type { TelemetryFrame } from '../../types';

interface SchedulerTimelineViewProps {
  frames: TelemetryFrame[];
  frame: TelemetryFrame | null;
  currentIndex: number;
  onSeek: (idx: number) => void;
}

const TRACKS: Array<{
  key: 'brake' | 'motor' | 'lidar' | 'planner' | 'infotainment' | 'mono';
  label: string;
  prioLabel: string;
}> = [
  { key: 'brake', label: 'aegis-brake', prioLabel: 'p18 · u103' },
  { key: 'motor', label: 'aegis-motor', prioLabel: 'p17 · u105' },
  { key: 'lidar', label: 'aegis-lidar', prioLabel: 'p16 · u101' },
  { key: 'planner', label: 'aegis-planner', prioLabel: 'p14 · u102' },
  { key: 'infotainment', label: 'aegis-infotainment', prioLabel: 'p10 [1-10] · u200' },
  { key: 'mono', label: 'aegis-mono', prioLabel: 'p10 baseline · u104' },
];

function colorForState(state: string): string {
  switch (state.toUpperCase()) {
    case 'READY':
    case 'RUNNING':
    case 'ACTIVE':
      return '#38bdf8';
    case 'RECEIVE':
    case 'SEND':
      return '#14b8a6';
    case 'REPLY':
      return '#22c55e';
    case 'SLEEP':
    case 'COND':
    case 'SEM':
      return '#475569';
    case 'MUTEX':
    case 'STALLED':
      return '#d97706';
    case 'DEAD':
    case 'COLLIDED':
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
  const schedH = 204;
  const labelW = 196;
  const plotLeft = labelW + 8;
  const plotRight = schedW - 14;
  const schedPlotW = plotRight - plotLeft;

  const hovered = hoverIdx !== null ? frames[hoverIdx] ?? null : null;
  const displayFrame = hovered ?? frame;

  // Chart geometry (SVG uses preserveAspectRatio="none" for line plot, HTML Y-axis stays crisp & undistorted!)
  const chartW = 760;
  const chartH = 140;
  const padL = 8;
  const padR = 8;
  const padTop = 10;
  const padBot = 10;
  const plotW = chartW - padL - padR;
  const plotH = chartH - padTop - padBot;

  const mapX = (i: number) => (frames.length > 1 ? padL + (i / (frames.length - 1)) * plotW : padL);
  const mapY = (speed: number) => padTop + (1 - Math.min(1, Math.max(0, speed / 34))) * plotH;
  const mapBrakeY = (brakePct: number) => mapY((Math.min(100, Math.max(0, brakePct)) / 100) * 34);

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

  const mapTorqueY = (tq: number) => {
    const norm = (Math.max(-180, Math.min(380, tq)) + 180) / 560;
    return padTop + (1 - norm) * plotH;
  };
  const monoTorquePts = frames
    .map((item, i) => `${mapX(i).toFixed(1)},${mapTorqueY(item.mono.motor_torque_nm ?? 17.5).toFixed(1)}`)
    .join(' ');
  const qnxTorquePts = frames
    .map((item, i) => `${mapX(i).toFixed(1)},${mapTorqueY(item.qnx.motor?.torque_nm ?? 17.5).toFixed(1)}`)
    .join(' ');

  const curX = mapX(Math.min(currentIndex, Math.max(0, frames.length - 1)));
  const hazardIdx = frames.findIndex((item) => item.hazard);
  const faultIdx = frames.findIndex((item) => item.fault_injected);
  const hasMonoSurge = frames.some((fr) => (fr.mono.motor_torque_nm ?? 0) >= 200);

  return (
    <div className="ws-sched-shell">
      {/* Track 1: QNX Fixed-Priority 5-ECU Thread State Matrix */}
      <div className="evidence-card">
        <div className="card-head-row">
          <div className="card-kicker">
            Fixed-Priority Scheduler &amp; Thread State Matrix (<code>DCMD_PROC_TIDSTATUS</code> · 5 QNX ECUs)
          </div>
          <span className="mono muted-caption">
            {displayFrame
              ? `T${displayFrame.tick} · brake ${displayFrame.qnx.procs.brake.state} · motor ${displayFrame.qnx.procs.motor?.state ?? 'RECEIVE'} · mono ${displayFrame.mono_world.collided ? 'COLLIDED' : displayFrame.mono.state}`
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
            const y = 10 + rIdx * 29;
            const barH = 16;
            return (
              <g key={tr.key}>
                <text x={8} y={y + 8} className="sched-proc-name mono">{tr.label}</text>
                <text x={8} y={y + 18} className="sched-proc-sub mono">{tr.prioLabel}</text>
                {frames.map((fr, i) => {
                  const colW = schedPlotW / Math.max(1, frames.length);
                  const x = plotLeft + i * colW;
                  const state =
                    tr.key === 'mono'
                      ? fr.mono_world.collided
                        ? 'COLLIDED'
                        : fr.mono.state
                      : fr.qnx.procs[tr.key]?.state ?? 'RECEIVE';
                  const restarted =
                    tr.key !== 'mono' &&
                    i > 0 &&
                    (fr.qnx.procs[tr.key]?.restarts ?? 0) > (frames[i - 1].qnx.procs[tr.key]?.restarts ?? 0);
                  const fill = colorForState(state);
                  return (
                    <g key={`${tr.key}-${i}`}>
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
                        <circle cx={x + colW / 2} cy={y + 2 + barH / 2} r={4.2} fill="#ffffff" stroke="#0f172a" strokeWidth={1.2} />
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
                y1={6}
                y2={schedH - 18}
                stroke="currentColor"
                strokeWidth={1.6}
                strokeOpacity={0.85}
              />
              {hoverIdx !== null && (
                <line
                  x1={plotLeft + (hoverIdx / Math.max(1, frames.length - 1)) * schedPlotW}
                  x2={plotLeft + (hoverIdx / Math.max(1, frames.length - 1)) * schedPlotW}
                  y1={6}
                  y2={schedH - 18}
                  stroke="#94a3b8"
                  strokeDasharray="3 3"
                  strokeWidth={1.2}
                />
              )}
            </>
          )}
          <text x={plotLeft} y={schedH - 3} className="sched-axis-lbl mono">T{frames[0]?.tick ?? 1}</text>
          <text x={plotRight} y={schedH - 3} textAnchor="end" className="sched-axis-lbl mono">
            T{frames[frames.length - 1]?.tick ?? 75} ({frames[frames.length - 1]?.t_sec.toFixed(2) ?? '3.75'}s)
          </text>
        </svg>

        <div className="chart-legend-row">
          <span><i className="swatch state-ready" /> READY</span>
          <span><i className="swatch state-recv" /> RECEIVE (IPC Wait)</span>
          <span><i className="swatch state-reply" /> REPLY</span>
          <span><i className="swatch state-sleep" /> SLEEP</span>
          <span><i className="swatch state-mutex" /> MUTEX / STALLED</span>
          <span><i className="swatch state-dead" /> DEAD / COLLIDED</span>
        </div>
      </div>

      {/* Track 2 & 3 Side-by-Side: Crisp HTML Axis Labels + Scalable Plot SVGs */}
      <div className="ws-charts-pair">
        <div className="evidence-card">
          <div className="card-head-row">
            <div className="card-kicker">Velocity &amp; AEB Trajectory (Click to Seek)</div>
            <span className="mono muted-caption">
              {displayFrame
                ? `QNX ${displayFrame.qnx_world.speed_mps.toFixed(1)} m/s (${Math.round(displayFrame.qnx_world.speed_mps * 2.23694)} mph · ${displayFrame.qnx.brake_pct.toFixed(0)}% AEB) · Mono ${displayFrame.mono_world.speed_mps.toFixed(1)} m/s`
                : ''}
            </span>
          </div>
          <div className="ws-decel-box ws-chart-frame">
            <div className="ws-chart-yaxis mono">
              <span>30 m/s</span>
              <span>15 m/s</span>
              <span>0</span>
            </div>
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
              {[30, 15, 0].map((val) => (
                <line
                  key={val}
                  x1={padL}
                  x2={chartW - padR}
                  y1={mapY(val)}
                  y2={mapY(val)}
                  stroke="currentColor"
                  strokeOpacity={0.14}
                  strokeDasharray="3 3"
                  strokeWidth="1"
                />
              ))}
              {qnxBrakeArea && <polygon fill="rgba(20, 184, 166, 0.16)" points={qnxBrakeArea} />}
              {hazardIdx >= 0 && (
                <line x1={mapX(hazardIdx)} x2={mapX(hazardIdx)} y1={padTop} y2={chartH - padBot} stroke="#f59e0b" strokeDasharray="3 3" strokeWidth="1.2" />
              )}
              {faultIdx >= 0 && (
                <line x1={mapX(faultIdx)} x2={mapX(faultIdx)} y1={padTop} y2={chartH - padBot} stroke="#ef4444" strokeDasharray="2 2" strokeWidth="1.2" />
              )}
              {monoPoints && <polyline fill="none" stroke="#ef4444" strokeWidth="2.1" strokeLinejoin="round" points={monoPoints} />}
              {qnxPoints && <polyline fill="none" stroke="#14b8a6" strokeWidth="2.4" strokeLinejoin="round" points={qnxPoints} />}
              <line x1={curX} x2={curX} y1={4} y2={chartH - 4} stroke="currentColor" strokeOpacity={0.75} strokeWidth="1.4" />
            </svg>
          </div>
          <div className="chart-legend-row">
            <span><i className="swatch qnx" /> QNX Speed (m/s)</span>
            <span><i className="swatch aeb" /> AEB Brake %</span>
            <span><i className="swatch mono-s" /> Monolithic Speed</span>
          </div>
        </div>

        <div className="evidence-card">
          <div className="card-head-row">
            <div className="card-kicker">EV Motor Torque (N·m) &amp; Interlock</div>
            <span className="mono muted-caption">
              {displayFrame
                ? `QNX ${(displayFrame.qnx.motor?.torque_nm ?? 0).toFixed(0)} N·m · Mono ${(displayFrame.mono.motor_torque_nm ?? 0).toFixed(0)} N·m`
                : ''}
            </span>
          </div>
          <div className="ws-decel-box ws-chart-frame">
            <div className="ws-chart-yaxis mono">
              <span>+350Nm</span>
              <span>0 Nm</span>
              <span>-150Nm</span>
            </div>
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
              {[350, 0, -150].map((val) => (
                <line
                  key={val}
                  x1={padL}
                  x2={chartW - padR}
                  y1={mapTorqueY(val)}
                  y2={mapTorqueY(val)}
                  stroke="currentColor"
                  strokeOpacity={val === 0 ? 0.30 : 0.14}
                  strokeDasharray={val === 0 ? undefined : '3 3'}
                  strokeWidth="1"
                />
              ))}
              {hazardIdx >= 0 && (
                <line x1={mapX(hazardIdx)} x2={mapX(hazardIdx)} y1={padTop} y2={chartH - padBot} stroke="#f59e0b" strokeDasharray="3 3" strokeWidth="1.2" />
              )}
              {faultIdx >= 0 && (
                <line x1={mapX(faultIdx)} x2={mapX(faultIdx)} y1={padTop} y2={chartH - padBot} stroke="#ef4444" strokeDasharray="2 2" strokeWidth="1.2" />
              )}
              {monoTorquePts && <polyline fill="none" stroke="#ef4444" strokeWidth="2.1" strokeLinejoin="round" points={monoTorquePts} />}
              {qnxTorquePts && <polyline fill="none" stroke="#14b8a6" strokeWidth="2.4" strokeLinejoin="round" points={qnxTorquePts} />}
              <line x1={curX} x2={curX} y1={4} y2={chartH - 4} stroke="currentColor" strokeOpacity={0.75} strokeWidth="1.4" />
            </svg>
          </div>
          <div className="chart-legend-row">
            <span><i className="swatch qnx" /> QNX Motor (0 N·m Torque Cut)</span>
            <span>
              <i className="swatch mono-s" />{' '}
              {hasMonoSurge ? 'Monolithic Surge (+350 N·m Rogue)' : 'Monolithic Motor (N·m)'}
            </span>
          </div>
        </div>
      </div>
    </div>
  );
}
