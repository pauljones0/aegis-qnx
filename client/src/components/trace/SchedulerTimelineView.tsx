import { useEffect, useState } from 'react';
import type { TelemetryFrame } from '../../types';

interface SchedulerTimelineViewProps {
  frames: TelemetryFrame[];
  frame: TelemetryFrame | null;
  currentIndex: number;
  brushedRange?: [number, number] | null;
  onSeek: (idx: number) => void;
  onBrushTickRange?: (range: [number, number] | null) => void;
}

const TRACKS: Array<{
  key: 'brake' | 'motor' | 'lidar' | 'planner' | 'infotainment' | 'mono';
  label: string;
  prioLabel: string;
}> = [
  { key: 'brake', label: 'aegis-brake', prioLabel: '18f · aegis_brake_t' },
  { key: 'motor', label: 'aegis-motor', prioLabel: '17f · aegis_motor_t' },
  { key: 'lidar', label: 'aegis-lidar', prioLabel: '16f · aegis_lidar_t' },
  { key: 'planner', label: 'aegis-planner', prioLabel: '14f · aegis_planner_t' },
  { key: 'infotainment', label: 'aegis-infotainment', prioLabel: '10->2s SPORADIC · u200' },
  { key: 'mono', label: 'aegis-mono', prioLabel: '10f baseline · u104' },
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
  brushedRange,
  onSeek,
  onBrushTickRange,
}: SchedulerTimelineViewProps) {
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [dragStartIdx, setDragStartIdx] = useState<number | null>(null);
  const [dragCurIdx, setDragCurIdx] = useState<number | null>(null);

  useEffect(() => {
    if (dragStartIdx === null) return;
    const onWinMouseUp = () => {
      try {
        if (dragCurIdx !== null && frames.length > 1) {
          const maxIdx = frames.length - 1;
          const lo = Math.max(0, Math.min(maxIdx, Math.min(dragStartIdx, dragCurIdx)));
          const hi = Math.max(0, Math.min(maxIdx, Math.max(dragStartIdx, dragCurIdx)));
          if (hi - lo >= 1 && onBrushTickRange && frames[lo] && frames[hi]) {
            onBrushTickRange([frames[lo].tick, frames[hi].tick]);
          } else {
            onSeek(lo);
          }
        }
      } finally {
        setDragStartIdx(null);
        setDragCurIdx(null);
      }
    };
    window.addEventListener('mouseup', onWinMouseUp);
    return () => window.removeEventListener('mouseup', onWinMouseUp);
  }, [dragStartIdx, dragCurIdx, frames, onBrushTickRange, onSeek]);

  // Plot-only SVG (labels are crisp HTML in a fixed gutter) stretched with preserveAspectRatio="none"
  const schedW = 1000;
  const rowStep = 27;
  const barH = 16;
  const schedH = TRACKS.length * rowStep;
  const plotLeft = 0;
  const schedPlotW = schedW;
  const ratioFromEvent = (e: { clientX: number; currentTarget: Element }) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return null;
    return Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  };

  const lastFrame = frames[frames.length - 1] ?? null;
  const sporadicDemotions = frames.reduce(
    (acc, fr, i) => acc + (i > 0 && fr.qnx.procs.infotainment.prio < frames[i - 1].qnx.procs.infotainment.prio ? 1 : 0),
    0,
  );
  const respawnTotal = lastFrame ? lastFrame.qnx.respawn_count ?? 0 : 0;
  const monoCrashFrame = frames.find((fr) => fr.mono_world.collided || !fr.mono.alive) ?? null;
  const qnxStopFrame = frames.find((fr, i) => i > 0 && fr.qnx_world.speed_mps <= 0.15 && frames[i - 1].qnx_world.speed_mps > 0.15) ?? null;

  const hovered = hoverIdx !== null ? frames[hoverIdx] ?? null : null;
  const displayFrame = hovered ?? frame;

  // HTML labels retain their size while the SVG stretches to fill the plot.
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

  const firstTick = frames[0]?.tick ?? 0;
  const lastTick = frames.at(-1)?.tick ?? firstTick;
  const tickSpan = lastTick - firstTick;
  const tickInterval = 15 * Math.max(1, Math.ceil(tickSpan / 75));
  const endClearance = tickSpan * 0.08;
  const timeTicks = frames.flatMap(({ tick }, index) => {
    const endpoint = index === 0 || index === frames.length - 1;
    const onInterval = tick % tickInterval === 0 && tick - firstTick > endClearance && lastTick - tick > endClearance;
    return endpoint || onInterval ? [{ tick, x: mapX(index) }] : [];
  });
  const timeAxis = (
    <div className="ws-chart-xaxis mono">
      {timeTicks.map(({ tick, x }) => (
        <span key={tick} style={{ left: `${x / chartW * 100}%` }}>T{tick}</span>
      ))}
    </div>
  );
  const timeGrid = timeTicks.map(({ tick, x }) => (
    <line
      key={tick}
      x1={x}
      x2={x}
      y1={padTop}
      y2={chartH - 2}
      className="curve-gridline curve-time-gridline"
      vectorEffect="non-scaling-stroke"
    />
  ));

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
      <div className="evidence-card sched-matrix-card">
        <div className="card-head-row">
          <div className="card-kicker">
            Fixed-Priority &amp; <code>SCHED_SPORADIC</code> Thread State Matrix (Drag to Brush Ticks)
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {brushedRange && onBrushTickRange && (
              <button
                type="button"
                className="pill-btn subtle active-pill"
                onClick={() => onBrushTickRange(null)}
                title="Clear timeline brush filter"
              >
                Brushed T{brushedRange[0]}..T{brushedRange[1]} ×
              </button>
            )}
            <span className="mono muted-caption">
              {displayFrame
                ? `T${displayFrame.tick} · brake ${displayFrame.qnx.procs.brake.state} · IVI p${displayFrame.qnx.procs.infotainment.prio}${displayFrame.qnx.procs.infotainment.sched_policy === 'SPORADIC' ? 's' : ''} (${displayFrame.qnx.procs.infotainment.secpol_type ?? 'aegis_ivi_t'})`
                : 'No frames loaded'}
            </span>
          </div>
        </div>

        <div className="sched-matrix">
          <div className="sched-labels" aria-hidden="true">
            {TRACKS.map((tr) => (
              <div key={tr.key} className="sched-label-row" style={{ height: rowStep }}>
                <span className="sched-proc-name mono">{tr.label}</span>
                <span className="sched-proc-sub mono">{tr.prioLabel}</span>
              </div>
            ))}
          </div>
          <div className="sched-plot-wrap">
            <svg
              className="ws-sched-svg"
              viewBox={`0 0 ${schedW} ${schedH}`}
              preserveAspectRatio="none"
              style={{ height: schedH }}
              onMouseLeave={() => {
                setHoverIdx(null);
              }}
              onMouseDown={(e) => {
                if (frames.length <= 1) return;
                const ratio = ratioFromEvent(e);
                if (ratio === null) return;
                const idx = Math.round(ratio * (frames.length - 1));
                setDragStartIdx(idx);
                setDragCurIdx(idx);
              }}
              onMouseMove={(e) => {
                if (frames.length <= 1) return;
                const ratio = ratioFromEvent(e);
                if (ratio === null) return;
                const idx = Math.round(ratio * (frames.length - 1));
                setHoverIdx(idx);
                if (dragStartIdx !== null) {
                  setDragCurIdx(idx);
                }
              }}
              onMouseUp={(e) => {
                e.stopPropagation();
                try {
                  if (dragStartIdx !== null && frames.length > 1) {
                    const ratio = ratioFromEvent(e);
                    if (ratio !== null) {
                      const endIdx = Math.round(ratio * (frames.length - 1));
                      const maxIdx = frames.length - 1;
                      const lo = Math.max(0, Math.min(maxIdx, Math.min(dragStartIdx, endIdx)));
                      const hi = Math.max(0, Math.min(maxIdx, Math.max(dragStartIdx, endIdx)));
                      if (hi - lo >= 1 && onBrushTickRange && frames[lo] && frames[hi]) {
                        onBrushTickRange([frames[lo].tick, frames[hi].tick]);
                      } else {
                        onSeek(lo);
                      }
                    }
                  } else if (hoverIdx !== null) {
                    onSeek(Math.max(0, Math.min(frames.length - 1, hoverIdx)));
                  }
                } finally {
                  setDragStartIdx(null);
                  setDragCurIdx(null);
                }
              }}
            >
              {TRACKS.map((tr, rIdx) => {
                const y = rIdx * rowStep + (rowStep - barH) / 2;
                const colW = schedPlotW / Math.max(1, frames.length);
                return (
                  <g key={tr.key}>
                    {frames.map((fr, i) => {
                      const x = plotLeft + i * colW;
                      const state =
                        tr.key === 'mono'
                          ? fr.mono_world.collided
                            ? 'COLLIDED'
                            : fr.mono.state
                          : fr.qnx.procs[tr.key]?.state ?? 'RECEIVE';
                      return (
                        <rect
                          key={`${tr.key}-${i}`}
                          x={x}
                          y={y}
                          width={Math.max(1.5, colW - 1.2)}
                          height={barH}
                          fill={colorForState(state)}
                          opacity={tr.key === 'infotainment' && state === 'SLEEP' ? 0.45 : 0.9}
                        />
                      );
                    })}
                  </g>
                );
              })}

              {frames.length > 0 && dragStartIdx !== null && dragCurIdx !== null && Math.abs(dragCurIdx - dragStartIdx) >= 1 && (
                <rect
                  x={plotLeft + (Math.min(dragStartIdx, dragCurIdx) / Math.max(1, frames.length - 1)) * schedPlotW}
                  y={1}
                  width={Math.max(4, (Math.abs(dragCurIdx - dragStartIdx) / Math.max(1, frames.length - 1)) * schedPlotW)}
                  height={schedH - 2}
                  fill="rgba(20, 184, 166, 0.22)"
                  stroke="#14b8a6"
                  strokeWidth={1.2}
                  vectorEffect="non-scaling-stroke"
                />
              )}

              {frames.length > 0 && (
                <>
                  <line
                    x1={plotLeft + (Math.min(currentIndex, frames.length - 1) / Math.max(1, frames.length - 1)) * schedPlotW}
                    x2={plotLeft + (Math.min(currentIndex, frames.length - 1) / Math.max(1, frames.length - 1)) * schedPlotW}
                    y1={0}
                    y2={schedH}
                    stroke="currentColor"
                    strokeWidth={1.6}
                    strokeOpacity={0.85}
                    vectorEffect="non-scaling-stroke"
                  />
                  {hoverIdx !== null && (
                    <line
                      x1={plotLeft + (hoverIdx / Math.max(1, frames.length - 1)) * schedPlotW}
                      x2={plotLeft + (hoverIdx / Math.max(1, frames.length - 1)) * schedPlotW}
                      y1={0}
                      y2={schedH}
                      stroke="#94a3b8"
                      strokeDasharray="3 3"
                      strokeWidth={1.2}
                      vectorEffect="non-scaling-stroke"
                    />
                  )}
                </>
              )}
            </svg>
            {/* Guardian respawn markers as crisp HTML dots (never distorted by the stretched SVG) */}
            {TRACKS.map((tr, rIdx) =>
              tr.key === 'mono'
                ? null
                : frames.map((fr, i) => {
                    if (i === 0) return null;
                    const k = tr.key as Exclude<typeof tr.key, 'mono'>;
                    const restarted =
                      (fr.qnx.procs[k]?.restarts ?? 0) > (frames[i - 1].qnx.procs[k]?.restarts ?? 0);
                    if (!restarted) return null;
                    return (
                      <span
                        key={`rs-${tr.key}-${i}`}
                        className="sched-respawn-dot"
                        style={{ left: `${((i + 0.5) / Math.max(1, frames.length)) * 100}%`, top: rIdx * rowStep + rowStep / 2 }}
                        title={`Guardian respawned ${tr.label} at T${fr.tick}`}
                      />
                    );
                  }),
            )}
            <div className="sched-axis mono">
              <span>T{frames[0]?.tick ?? 1}</span>
              <span>
                T{frames[frames.length - 1]?.tick ?? 75} ({frames[frames.length - 1]?.t_sec.toFixed(2) ?? '3.75'}s)
              </span>
            </div>
          </div>
        </div>

        <div className="sched-insights">
          <div className="sched-insight amber">
            <b className="mono">{sporadicDemotions > 0 ? `${sporadicDemotions}× 10→2` : 'p10 armed'}</b>
            <span>SCHED_SPORADIC demotions · aegis-infotainment u200</span>
          </div>
          <div className="sched-insight teal">
            <b className="mono">{respawnTotal}</b>
            <span>Guardian respawns (PROCESS_DEATH pulse)</span>
          </div>
          <div className="sched-insight coral">
            <b className="mono">{monoCrashFrame ? `T${monoCrashFrame.tick}` : '—'}</b>
            <span>Monolithic lost all 5 ADAS roles</span>
          </div>
          <div className="sched-insight teal">
            <b className="mono">
              {qnxStopFrame && lastFrame ? `T${qnxStopFrame.tick} · ${lastFrame.qnx_world.obstacle_dist_m.toFixed(2)} m` : lastFrame ? `${lastFrame.qnx_world.speed_mps.toFixed(1)} m/s` : '—'}
            </b>
            <span>{qnxStopFrame ? 'QNX safe stop · gap to obstacle' : 'QNX speed (no stop yet)'}</span>
          </div>
        </div>

        <div className="chart-legend-row">
          <span><i className="swatch state-ready" /> READY</span>
          <span><i className="swatch state-recv" /> RECEIVE (IPC Wait)</span>
          <span><i className="swatch state-reply" /> REPLY</span>
          <span><i className="swatch state-sleep" /> SLEEP</span>
          <span><i className="swatch state-mutex" /> MUTEX / STALLED</span>
          <span><i className="swatch state-dead" /> DEAD / COLLIDED</span>
          <span><i className="swatch-dot state-respawn" /> RESPAWN (Guardian)</span>
        </div>
      </div>

      {/* Track 2 & 3 stacked beside the matrix: Crisp HTML Axis Labels + Scalable Plot SVGs */}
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
              <span style={{ top: `${(mapY(30) / chartH) * 100}%` }}>30 m/s</span>
              <span style={{ top: `${(mapY(15) / chartH) * 100}%` }}>15 m/s</span>
              <span style={{ top: `${(mapY(0) / chartH) * 100}%` }}>0 m/s</span>
            </div>
            <svg
              className="chart-svg"
              viewBox={`0 0 ${chartW} ${chartH}`}
              preserveAspectRatio="none"
              onMouseLeave={() => setHoverIdx(null)}
              onMouseMove={(e) => {
                if (frames.length <= 1) return;
                const rect = e.currentTarget.getBoundingClientRect();
                if (rect.width <= 0) return;
                const relX = ((e.clientX - rect.left) / rect.width) * chartW;
                const ratio = Math.max(0, Math.min(1, (relX - padL) / plotW));
                setHoverIdx(Math.round(ratio * (frames.length - 1)));
              }}
              onClick={(e) => {
                if (frames.length <= 1) return;
                const rect = e.currentTarget.getBoundingClientRect();
                if (rect.width <= 0) return;
                const relX = ((e.clientX - rect.left) / rect.width) * chartW;
                const ratio = Math.max(0, Math.min(1, (relX - padL) / plotW));
                onSeek(Math.round(ratio * (frames.length - 1)));
              }}
            >
              {timeGrid}
              {[30, 15, 0].map((val) => (
                <line
                  key={val}
                  x1={padL}
                  x2={chartW - padR}
                  y1={mapY(val)}
                  y2={mapY(val)}
                  className="curve-gridline"
                  strokeDasharray={val === 0 ? undefined : '3 3'}
                  vectorEffect="non-scaling-stroke"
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
            {timeAxis}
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
              <span style={{ top: `${(mapTorqueY(350) / chartH) * 100}%` }}>+350 N·m</span>
              <span style={{ top: `${(mapTorqueY(0) / chartH) * 100}%` }}>0 N·m</span>
              <span style={{ top: `${(mapTorqueY(-150) / chartH) * 100}%` }}>−150 N·m</span>
            </div>
            <svg
              className="chart-svg"
              viewBox={`0 0 ${chartW} ${chartH}`}
              preserveAspectRatio="none"
              onMouseLeave={() => setHoverIdx(null)}
              onMouseMove={(e) => {
                if (frames.length <= 1) return;
                const rect = e.currentTarget.getBoundingClientRect();
                if (rect.width <= 0) return;
                const relX = ((e.clientX - rect.left) / rect.width) * chartW;
                const ratio = Math.max(0, Math.min(1, (relX - padL) / plotW));
                setHoverIdx(Math.round(ratio * (frames.length - 1)));
              }}
              onClick={(e) => {
                if (frames.length <= 1) return;
                const rect = e.currentTarget.getBoundingClientRect();
                if (rect.width <= 0) return;
                const relX = ((e.clientX - rect.left) / rect.width) * chartW;
                const ratio = Math.max(0, Math.min(1, (relX - padL) / plotW));
                onSeek(Math.round(ratio * (frames.length - 1)));
              }}
            >
              {timeGrid}
              {[350, 0, -150].map((val) => (
                <line
                  key={val}
                  x1={padL}
                  x2={chartW - padR}
                  y1={mapTorqueY(val)}
                  y2={mapTorqueY(val)}
                  className="curve-gridline"
                  strokeDasharray={val === 0 ? undefined : '3 3'}
                  vectorEffect="non-scaling-stroke"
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
            {timeAxis}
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
