import { useMemo, useRef, useState } from 'react';
import type { TelemetryFrame } from '../../types';

interface SchedulerTimelineViewProps {
  frames: TelemetryFrame[];
  frame: TelemetryFrame | null;
  currentIndex: number;
  isActiveView?: boolean;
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
      return 'var(--sched-ready)';
    case 'RECEIVE':
    case 'SEND':
      return 'var(--sched-recv)';
    case 'REPLY':
      return 'var(--sched-reply)';
    case 'SLEEP':
    case 'COND':
    case 'SEM':
      return 'var(--sched-sleep)';
    case 'MUTEX':
    case 'STALLED':
      return 'var(--sched-mutex)';
    case 'DEAD':
    case 'COLLIDED':
      return 'var(--sched-dead)';
    default:
      return 'var(--sched-idle)';
  }
}

const CHART_W = 760;
const CHART_H = 140;
const PAD_L = 8;
const PAD_R = 8;
const PAD_TOP = 10;
const PAD_BOT = 10;
const PLOT_W = CHART_W - PAD_L - PAD_R;
const PLOT_H = CHART_H - PAD_TOP - PAD_BOT;
const SCHED_W = 1000;
const ROW_STEP = 27;
const BAR_H = 16;
const SCHED_H = TRACKS.length * ROW_STEP;
const PLOT_LEFT = 0;
const SCHED_PLOT_W = SCHED_W;

export function SchedulerTimelineView({
  frames,
  frame,
  currentIndex,
  isActiveView = true,
  brushedRange,
  onSeek,
  onBrushTickRange,
}: SchedulerTimelineViewProps) {
  const frozenFramesRef = useRef(frames);
  if (isActiveView) frozenFramesRef.current = frames;
  const activeFrames = frozenFramesRef.current;
  const [hoverIdx, setHoverIdx] = useState<number | null>(null);
  const [dragStartIdx, setDragStartIdx] = useState<number | null>(null);
  const [dragCurIdx, setDragCurIdx] = useState<number | null>(null);
  const [zoom, setZoom] = useState<1 | 2 | 4>(1);

  const ratioFromEvent = (e: { clientX: number; currentTarget: Element }) => {
    const rect = e.currentTarget.getBoundingClientRect();
    if (rect.width <= 0) return null;
    return Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width));
  };

  const {
    lastFrame,
    sporadicDemotions,
    respawnTotal,
    monoCrashFrame,
    qnxStopFrame,
    hazardIdx,
    faultIdx,
    hasMonoSurge,
  } = useMemo(() => {
    const last = activeFrames[activeFrames.length - 1] ?? null;
    return {
      lastFrame: last,
      sporadicDemotions: activeFrames.reduce(
        (acc, fr, i) => acc + (i > 0 && fr.qnx.procs.infotainment.prio < activeFrames[i - 1].qnx.procs.infotainment.prio ? 1 : 0),
        0,
      ),
      respawnTotal: last ? last.qnx.respawn_count ?? 0 : 0,
      monoCrashFrame: activeFrames.find((fr) => fr.mono_world.collided || !fr.mono.alive) ?? null,
      qnxStopFrame: activeFrames.find((fr, i) => i > 0 && fr.qnx_world.speed_mps <= 0.15 && activeFrames[i - 1].qnx_world.speed_mps > 0.15) ?? null,
      hazardIdx: activeFrames.findIndex((item) => item.hazard),
      faultIdx: activeFrames.findIndex((item) => item.fault_injected),
      hasMonoSurge: activeFrames.some((fr) => (fr.mono.motor_torque_nm ?? 0) >= 200),
    };
  }, [activeFrames]);

  const runLengthRows = useMemo(() => {
    const colW = SCHED_PLOT_W / Math.max(1, activeFrames.length);
    return TRACKS.map((tr, rIdx) => {
      const y = rIdx * ROW_STEP + (ROW_STEP - BAR_H) / 2;
      const segs: Array<{ key: string; x: number; w: number; color: string; opacity: number }> = [];
      let runStart = 0;
      let runState = '';
      let runDim = false;
      for (let i = 0; i <= activeFrames.length; i += 1) {
        const fr = activeFrames[i];
        const nextState = fr
          ? tr.key === 'mono'
            ? fr.mono_world.collided
              ? 'COLLIDED'
              : fr.mono.state
            : fr.qnx.procs[tr.key]?.state ?? 'RECEIVE'
          : '';
        const nextDim = tr.key === 'infotainment' && nextState === 'SLEEP';
        if (i === 0) {
          runStart = 0;
          runState = nextState;
          runDim = nextDim;
          continue;
        }
        if (i === activeFrames.length || nextState !== runState || nextDim !== runDim) {
          if (runState) {
            const span = i - runStart;
            segs.push({
              key: `${tr.key}-${runStart}`,
              x: PLOT_LEFT + runStart * colW,
              w: Math.max(1.5, span * colW - (i === activeFrames.length ? 0 : 0.6)),
              color: colorForState(runState),
              opacity: runDim ? 0.45 : 0.92,
            });
          }
          runStart = i;
          runState = nextState;
          runDim = nextDim;
        }
      }
      return { key: tr.key, y, segs };
    });
  }, [activeFrames]);

  const respawnMarkers = useMemo(() => {
    const markers: Array<{ key: string; leftPct: number; top: number; title: string }> = [];
    for (let rIdx = 0; rIdx < TRACKS.length; rIdx += 1) {
      const tr = TRACKS[rIdx];
      if (tr.key === 'mono') continue;
      const k = tr.key as Exclude<typeof tr.key, 'mono'>;
      for (let i = 1; i < activeFrames.length; i += 1) {
        const fr = activeFrames[i];
        if ((fr.qnx.procs[k]?.restarts ?? 0) > (activeFrames[i - 1].qnx.procs[k]?.restarts ?? 0)) {
          markers.push({
            key: `rs-${tr.key}-${i}`,
            leftPct: ((i + 0.5) / Math.max(1, activeFrames.length)) * 100,
            top: rIdx * ROW_STEP + ROW_STEP / 2,
            title: `Guardian respawned ${tr.label} at T${fr.tick}`,
          });
        }
      }
    }
    return markers;
  }, [activeFrames]);

  const hovered = hoverIdx !== null ? activeFrames[hoverIdx] ?? null : null;
  const displayFrame = hovered ?? frame;

  const mapX = (i: number) => (frames.length > 1 ? PAD_L + (i / (frames.length - 1)) * PLOT_W : PAD_L);
  const mapY = (speed: number) => PAD_TOP + (1 - Math.min(1, Math.max(0, speed / 34))) * PLOT_H;
  const mapTorqueY = (tq: number) => {
    const norm = (Math.max(-180, Math.min(380, tq)) + 180) / 560;
    return PAD_TOP + (1 - norm) * PLOT_H;
  };

  const { timeTicks, monoPoints, qnxPoints, qnxBrakeArea, monoTorquePts, qnxTorquePts } = useMemo(() => {
    const mapXLocal = (i: number) => (activeFrames.length > 1 ? PAD_L + (i / (activeFrames.length - 1)) * PLOT_W : PAD_L);
    const mapYLocal = (speed: number) => PAD_TOP + (1 - Math.min(1, Math.max(0, speed / 34))) * PLOT_H;
    const mapBrakeYLocal = (brakePct: number) => mapYLocal((Math.min(100, Math.max(0, brakePct)) / 100) * 34);
    const mapTorqueYLocal = (tq: number) => {
      const norm = (Math.max(-180, Math.min(380, tq)) + 180) / 560;
      return PAD_TOP + (1 - norm) * PLOT_H;
    };
    const firstTick = activeFrames[0]?.tick ?? 0;
    const lastTick = activeFrames.at(-1)?.tick ?? firstTick;
    const tickSpan = lastTick - firstTick;
    const tickInterval = 15 * Math.max(1, Math.ceil(tickSpan / 75));
    const endClearance = tickSpan * 0.08;
    const ticks = activeFrames.flatMap(({ tick }, index) => {
      const endpoint = index === 0 || index === activeFrames.length - 1;
      const onInterval = tick % tickInterval === 0 && tick - firstTick > endClearance && lastTick - tick > endClearance;
      return endpoint || onInterval ? [{ tick, x: mapXLocal(index) }] : [];
    });
    return {
      timeTicks: ticks,
      monoPoints: activeFrames.map((item, i) => `${mapXLocal(i).toFixed(1)},${mapYLocal(item.mono_world.speed_mps).toFixed(1)}`).join(' '),
      qnxPoints: activeFrames.map((item, i) => `${mapXLocal(i).toFixed(1)},${mapYLocal(item.qnx_world.speed_mps).toFixed(1)}`).join(' '),
      qnxBrakeArea:
        activeFrames.length > 1
          ? `${PAD_L},${mapYLocal(0)} ${activeFrames
              .map((item, i) => `${mapXLocal(i).toFixed(1)},${mapBrakeYLocal(item.qnx.brake_pct).toFixed(1)}`)
              .join(' ')} ${mapXLocal(activeFrames.length - 1).toFixed(1)},${mapYLocal(0)}`
          : '',
      monoTorquePts: activeFrames.map((item, i) => `${mapXLocal(i).toFixed(1)},${mapTorqueYLocal(item.mono.motor_torque_nm ?? 17.5).toFixed(1)}`).join(' '),
      qnxTorquePts: activeFrames.map((item, i) => `${mapXLocal(i).toFixed(1)},${mapTorqueYLocal(item.qnx.motor?.torque_nm ?? 17.5).toFixed(1)}`).join(' '),
    };
  }, [activeFrames]);

  const brushedIdxRange = useMemo<[number, number] | null>(() => {
    if (!brushedRange || activeFrames.length < 2) return null;
    const [tMin, tMax] = brushedRange;
    const lo = activeFrames.findIndex((fr) => fr.tick >= tMin);
    let hi = -1;
    for (let i = activeFrames.length - 1; i >= 0; i -= 1) {
      if (activeFrames[i].tick <= tMax) {
        hi = i;
        break;
      }
    }
    if (lo < 0 || hi < lo) return null;
    return [lo, hi];
  }, [brushedRange, activeFrames]);

  const timeAxis = (
    <div className="ws-chart-xaxis mono">
      {timeTicks.map(({ tick, x }) => (
        <span key={tick} style={{ left: `${(x / CHART_W) * 100}%` }}>T{tick}</span>
      ))}
    </div>
  );
  const timeGrid = timeTicks.map(({ tick, x }) => (
    <line
      key={tick}
      x1={x}
      x2={x}
      y1={PAD_TOP}
      y2={CHART_H - 2}
      className="curve-gridline curve-time-gridline"
      vectorEffect="non-scaling-stroke"
    />
  ));

  const curX = mapX(Math.min(currentIndex, Math.max(0, frames.length - 1)));
  const hoverX = hoverIdx !== null && frames.length > 0 ? mapX(Math.min(hoverIdx, frames.length - 1)) : null;

  return (
    <div className="ws-sched-shell">
      {/* Track 1: QNX Fixed-Priority 5-ECU Thread State Matrix */}
      <div className="evidence-card sched-matrix-card">
        <div className="card-head-row">
          <div className="card-kicker">
            Fixed-Priority &amp; <code>SCHED_SPORADIC</code> Thread State Matrix (Drag to Brush Ticks)
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <div className="sched-zoom-group" role="group" aria-label="Scheduler timeline zoom">
              {([1, 2, 4] as const).map((z) => (
                <button
                  key={z}
                  type="button"
                  aria-pressed={zoom === z}
                  className={`pill-btn subtle ${zoom === z ? 'active-pill' : ''}`}
                  onClick={() => setZoom(z)}
                >
                  {z}×
                </button>
              ))}
            </div>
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
              <div key={tr.key} className="sched-label-row" style={{ height: ROW_STEP }}>
                <span className="sched-proc-name mono">{tr.label}</span>
                <span className="sched-proc-sub mono">{tr.prioLabel}</span>
              </div>
            ))}
          </div>
          <div className="sched-plot-wrap">
            <div className="sched-plot-inner" style={{ width: `${zoom * 100}%`, position: 'relative' }}>
              <svg
                className="ws-sched-svg"
                viewBox={`0 0 ${SCHED_W} ${SCHED_H}`}
                preserveAspectRatio="none"
                style={{ height: SCHED_H }}
                onPointerLeave={() => setHoverIdx(null)}
                onPointerDown={(e) => {
                  if (frames.length <= 1 || e.button !== 0) return;
                  const ratio = ratioFromEvent(e);
                  if (ratio === null) return;
                  const idx = Math.round(ratio * (frames.length - 1));
                  e.currentTarget.setPointerCapture?.(e.pointerId);
                  setDragStartIdx(idx);
                  setDragCurIdx(idx);
                }}
                onPointerMove={(e) => {
                  if (frames.length <= 1) return;
                  const ratio = ratioFromEvent(e);
                  if (ratio === null) return;
                  const idx = Math.round(ratio * (frames.length - 1));
                  setHoverIdx(idx);
                  if (dragStartIdx !== null) {
                    setDragCurIdx(idx);
                  }
                }}
                onPointerUp={(e) => {
                  e.stopPropagation();
                  if (e.currentTarget.hasPointerCapture?.(e.pointerId)) {
                    e.currentTarget.releasePointerCapture(e.pointerId);
                  }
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
                onPointerCancel={() => {
                  setDragStartIdx(null);
                  setDragCurIdx(null);
                  setHoverIdx(null);
                }}
              >
                {runLengthRows.map((row) => (
                  <g key={row.key}>
                    {row.segs.map((seg) => (
                      <rect
                        key={seg.key}
                        x={seg.x}
                        y={row.y}
                        width={seg.w}
                        height={BAR_H}
                        fill={seg.color}
                        opacity={seg.opacity}
                      />
                    ))}
                  </g>
                ))}

                {brushedIdxRange && dragStartIdx === null && (
                  <rect
                    x={PLOT_LEFT + (brushedIdxRange[0] / Math.max(1, frames.length - 1)) * SCHED_PLOT_W}
                    y={1}
                    width={Math.max(4, ((brushedIdxRange[1] - brushedIdxRange[0]) / Math.max(1, frames.length - 1)) * SCHED_PLOT_W)}
                    height={SCHED_H - 2}
                    fill="var(--sched-brush-fill)"
                    stroke="var(--sched-brush-stroke)"
                    strokeWidth={1.2}
                    vectorEffect="non-scaling-stroke"
                  />
                )}

                {frames.length > 0 && dragStartIdx !== null && dragCurIdx !== null && Math.abs(dragCurIdx - dragStartIdx) >= 1 && (
                  <rect
                    x={PLOT_LEFT + (Math.min(dragStartIdx, dragCurIdx) / Math.max(1, frames.length - 1)) * SCHED_PLOT_W}
                    y={1}
                    width={Math.max(4, (Math.abs(dragCurIdx - dragStartIdx) / Math.max(1, frames.length - 1)) * SCHED_PLOT_W)}
                    height={SCHED_H - 2}
                    fill="var(--sched-brush-fill)"
                    stroke="var(--sched-brush-stroke)"
                    strokeWidth={1.2}
                    vectorEffect="non-scaling-stroke"
                  />
                )}

                {frames.length > 0 && (
                  <>
                    <line
                      x1={PLOT_LEFT + (Math.min(currentIndex, frames.length - 1) / Math.max(1, frames.length - 1)) * SCHED_PLOT_W}
                      x2={PLOT_LEFT + (Math.min(currentIndex, frames.length - 1) / Math.max(1, frames.length - 1)) * SCHED_PLOT_W}
                      y1={0}
                      y2={SCHED_H}
                      stroke="currentColor"
                      strokeWidth={1.6}
                      strokeOpacity={0.85}
                      vectorEffect="non-scaling-stroke"
                    />
                    {hoverIdx !== null && (
                      <line
                        x1={PLOT_LEFT + (hoverIdx / Math.max(1, frames.length - 1)) * SCHED_PLOT_W}
                        x2={PLOT_LEFT + (hoverIdx / Math.max(1, frames.length - 1)) * SCHED_PLOT_W}
                        y1={0}
                        y2={SCHED_H}
                        stroke="var(--sched-hover)"
                        strokeDasharray="3 3"
                        strokeWidth={1.2}
                        vectorEffect="non-scaling-stroke"
                      />
                    )}
                  </>
                )}
              </svg>
              {/* Guardian respawn markers as crisp HTML dots */}
              {respawnMarkers.map((m) => (
                <span
                  key={m.key}
                  className="sched-respawn-dot"
                  style={{ left: `${m.leftPct}%`, top: m.top }}
                  title={m.title}
                />
              ))}
              <div className="sched-axis mono">
                <span>{frames.length > 0 ? `T${frames[0].tick}` : 'No ticks'}</span>
                <span>
                  {frames.length > 0
                    ? `T${frames[frames.length - 1].tick} (${frames[frames.length - 1].t_sec.toFixed(2)}s)`
                    : '—'}
                </span>
              </div>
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
            <span>Single-process lost all 5 ADAS roles</span>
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
              <span style={{ top: `${(mapY(30) / CHART_H) * 100}%` }}>30 m/s</span>
              <span style={{ top: `${(mapY(15) / CHART_H) * 100}%` }}>15 m/s</span>
              <span style={{ top: `${(mapY(0) / CHART_H) * 100}%` }}>0 m/s</span>
            </div>
            <svg
              className="chart-svg"
              viewBox={`0 0 ${CHART_W} ${CHART_H}`}
              preserveAspectRatio="none"
              onMouseLeave={() => setHoverIdx(null)}
              onMouseMove={(e) => {
                if (frames.length <= 1) return;
                const rect = e.currentTarget.getBoundingClientRect();
                if (rect.width <= 0) return;
                const relX = ((e.clientX - rect.left) / rect.width) * CHART_W;
                const ratio = Math.max(0, Math.min(1, (relX - PAD_L) / PLOT_W));
                setHoverIdx(Math.round(ratio * (frames.length - 1)));
              }}
              onClick={(e) => {
                if (frames.length <= 1) return;
                const rect = e.currentTarget.getBoundingClientRect();
                if (rect.width <= 0) return;
                const relX = ((e.clientX - rect.left) / rect.width) * CHART_W;
                const ratio = Math.max(0, Math.min(1, (relX - PAD_L) / PLOT_W));
                onSeek(Math.round(ratio * (frames.length - 1)));
              }}
            >
              {timeGrid}
              {[30, 15, 0].map((val) => (
                <line
                  key={val}
                  x1={PAD_L}
                  x2={CHART_W - PAD_R}
                  y1={mapY(val)}
                  y2={mapY(val)}
                  className="curve-gridline"
                  strokeDasharray={val === 0 ? undefined : '3 3'}
                  vectorEffect="non-scaling-stroke"
                />
              ))}
              {brushedIdxRange && (
                <rect
                  x={mapX(brushedIdxRange[0])}
                  y={PAD_TOP}
                  width={Math.max(4, mapX(brushedIdxRange[1]) - mapX(brushedIdxRange[0]))}
                  height={PLOT_H}
                  fill="var(--sched-brush-fill)"
                  stroke="var(--sched-brush-stroke)"
                  strokeWidth={1}
                  vectorEffect="non-scaling-stroke"
                />
              )}
              {qnxBrakeArea && <polygon fill="var(--sched-aeb-fill)" points={qnxBrakeArea} />}
              {hazardIdx >= 0 && (
                <line x1={mapX(hazardIdx)} x2={mapX(hazardIdx)} y1={PAD_TOP} y2={CHART_H - PAD_BOT} stroke="var(--sched-hazard)" strokeDasharray="3 3" strokeWidth="1.2" vectorEffect="non-scaling-stroke" />
              )}
              {faultIdx >= 0 && (
                <line x1={mapX(faultIdx)} x2={mapX(faultIdx)} y1={PAD_TOP} y2={CHART_H - PAD_BOT} stroke="var(--sched-fault)" strokeDasharray="2 2" strokeWidth="1.2" vectorEffect="non-scaling-stroke" />
              )}
              {monoPoints && <polyline fill="none" stroke="var(--sched-mono)" strokeWidth="2.1" strokeLinejoin="round" points={monoPoints} vectorEffect="non-scaling-stroke" />}
              {qnxPoints && <polyline fill="none" stroke="var(--sched-qnx)" strokeWidth="2.4" strokeLinejoin="round" points={qnxPoints} vectorEffect="non-scaling-stroke" />}
              {hoverX !== null && (
                <line x1={hoverX} x2={hoverX} y1={PAD_TOP} y2={CHART_H - 2} stroke="var(--sched-hover)" strokeDasharray="3 3" strokeWidth="1.2" vectorEffect="non-scaling-stroke" />
              )}
              <line x1={curX} x2={curX} y1={4} y2={CHART_H - 4} stroke="currentColor" strokeOpacity={0.75} strokeWidth="1.4" vectorEffect="non-scaling-stroke" />
            </svg>
            {timeAxis}
          </div>
          <div className="chart-legend-row">
            <span><i className="swatch qnx" /> QNX Speed (m/s)</span>
            <span><i className="swatch aeb" /> AEB Brake %</span>
            <span><i className="swatch mono-s" /> Single-process Speed</span>
            {hazardIdx >= 0 && <span><i className="swatch hazard-m" /> Cut-In Hazard</span>}
            {faultIdx >= 0 && <span><i className="swatch fault-m" /> Fault Injected</span>}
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
              <span style={{ top: `${(mapTorqueY(350) / CHART_H) * 100}%` }}>+350 N·m</span>
              <span style={{ top: `${(mapTorqueY(0) / CHART_H) * 100}%` }}>0 N·m</span>
              <span style={{ top: `${(mapTorqueY(-150) / CHART_H) * 100}%` }}>−150 N·m</span>
            </div>
            <svg
              className="chart-svg"
              viewBox={`0 0 ${CHART_W} ${CHART_H}`}
              preserveAspectRatio="none"
              onMouseLeave={() => setHoverIdx(null)}
              onMouseMove={(e) => {
                if (frames.length <= 1) return;
                const rect = e.currentTarget.getBoundingClientRect();
                if (rect.width <= 0) return;
                const relX = ((e.clientX - rect.left) / rect.width) * CHART_W;
                const ratio = Math.max(0, Math.min(1, (relX - PAD_L) / PLOT_W));
                setHoverIdx(Math.round(ratio * (frames.length - 1)));
              }}
              onClick={(e) => {
                if (frames.length <= 1) return;
                const rect = e.currentTarget.getBoundingClientRect();
                if (rect.width <= 0) return;
                const relX = ((e.clientX - rect.left) / rect.width) * CHART_W;
                const ratio = Math.max(0, Math.min(1, (relX - PAD_L) / PLOT_W));
                onSeek(Math.round(ratio * (frames.length - 1)));
              }}
            >
              {timeGrid}
              {[350, 0, -150].map((val) => (
                <line
                  key={val}
                  x1={PAD_L}
                  x2={CHART_W - PAD_R}
                  y1={mapTorqueY(val)}
                  y2={mapTorqueY(val)}
                  className="curve-gridline"
                  strokeDasharray={val === 0 ? undefined : '3 3'}
                  vectorEffect="non-scaling-stroke"
                />
              ))}
              {brushedIdxRange && (
                <rect
                  x={mapX(brushedIdxRange[0])}
                  y={PAD_TOP}
                  width={Math.max(4, mapX(brushedIdxRange[1]) - mapX(brushedIdxRange[0]))}
                  height={PLOT_H}
                  fill="var(--sched-brush-fill)"
                  stroke="var(--sched-brush-stroke)"
                  strokeWidth={1}
                  vectorEffect="non-scaling-stroke"
                />
              )}
              {hazardIdx >= 0 && (
                <line x1={mapX(hazardIdx)} x2={mapX(hazardIdx)} y1={PAD_TOP} y2={CHART_H - PAD_BOT} stroke="var(--sched-hazard)" strokeDasharray="3 3" strokeWidth="1.2" vectorEffect="non-scaling-stroke" />
              )}
              {faultIdx >= 0 && (
                <line x1={mapX(faultIdx)} x2={mapX(faultIdx)} y1={PAD_TOP} y2={CHART_H - PAD_BOT} stroke="var(--sched-fault)" strokeDasharray="2 2" strokeWidth="1.2" vectorEffect="non-scaling-stroke" />
              )}
              {monoTorquePts && <polyline fill="none" stroke="var(--sched-mono)" strokeWidth="2.1" strokeLinejoin="round" points={monoTorquePts} vectorEffect="non-scaling-stroke" />}
              {qnxTorquePts && <polyline fill="none" stroke="var(--sched-qnx)" strokeWidth="2.4" strokeLinejoin="round" points={qnxTorquePts} vectorEffect="non-scaling-stroke" />}
              {hoverX !== null && (
                <line x1={hoverX} x2={hoverX} y1={PAD_TOP} y2={CHART_H - 2} stroke="var(--sched-hover)" strokeDasharray="3 3" strokeWidth="1.2" vectorEffect="non-scaling-stroke" />
              )}
              <line x1={curX} x2={curX} y1={4} y2={CHART_H - 4} stroke="currentColor" strokeOpacity={0.75} strokeWidth="1.4" vectorEffect="non-scaling-stroke" />
            </svg>
            {timeAxis}
          </div>
          <div className="chart-legend-row">
            <span><i className="swatch qnx" /> QNX Motor (0 N·m Torque Cut)</span>
            <span>
              <i className="swatch mono-s" />{' '}
              {hasMonoSurge ? 'Single-process Surge (+350 N·m Rogue)' : 'Single-process Motor (N·m)'}
            </span>
            {hazardIdx >= 0 && <span><i className="swatch hazard-m" /> Cut-In Hazard</span>}
            {faultIdx >= 0 && <span><i className="swatch fault-m" /> Fault Injected</span>}
          </div>
        </div>
      </div>
    </div>
  );
}
