import { useMemo, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import type { QnxTracePacket, TraceSeverity } from '../../data/qnxDissector';
import type { FaultChipId } from '../../types';

interface IpcFlowGraphViewProps {
  packets: QnxTracePacket[];
  selectedPacketNo: number | null;
  currentTick: number;
  draggingFault?: FaultChipId | null;
  onSelectPacket: (pkt: QnxTracePacket) => void;
  onOpenInDissector: (pkt: QnxTracePacket) => void;
  onTriggerNodeFault?: (nodeId: string, droppedFault?: FaultChipId) => void;
}

interface SwimlaneColumn {
  id: string;
  label: string;
  sub: string;
  x: number;
  isMono?: boolean;
  faultHint?: FaultChipId;
}

const COLUMNS: SwimlaneColumn[] = [
  { id: 'guardian', label: 'aegis-guardian', sub: 'p20 · u0 · kernel/wdt', x: 100 },
  { id: 'lidar', label: 'aegis-lidar', sub: 'p16 · u101 · resmgr', x: 268, faultHint: 'kill_lidar' },
  { id: 'planner', label: 'aegis-planner', sub: 'p14 · u102 · RNLI', x: 436, faultHint: 'segv_planner' },
  { id: 'motor', label: 'aegis-motor', sub: 'p17 · u105 · inverter', x: 604, faultHint: 'rogue_motor' },
  { id: 'brake', label: 'aegis-brake', sub: 'p18 · u103 · actuator', x: 772, faultHint: 'rogue_brake' },
  { id: 'infotainment', label: 'aegis-infotainment', sub: 'p10 · u200 · R-LI', x: 940, faultHint: 'cpu_flood' },
  { id: 'mono', label: 'aegis-mono', sub: 'p10 · u104 · fused', x: 1118, isMono: true },
];

function resolveColumnIndex(endpoint: string, fallbackArch: 'qnx' | 'mono'): number {
  const lower = endpoint.toLowerCase();
  if (lower.includes('mono')) return 6;
  if (lower.includes('infotainment') || lower.includes('u200')) return 5;
  if (lower.includes('timer') || lower.includes('guardian') || lower.includes('procmgr') || lower.includes('injector')) return 0;
  if (lower.includes('motor') || lower.includes('torque')) return 3;
  if (lower.includes('brake') || lower.includes('actuator')) return 4;
  if (lower.includes('planner')) return 2;
  if (lower.includes('lidar')) return 1;
  return fallbackArch === 'mono' ? 6 : 0;
}

function colorForSeverity(sev: TraceSeverity): string {
  switch (sev) {
    case 'crit':
      return 'var(--accent-coral)';
    case 'warn':
      return 'var(--accent-amber)';
    case 'allow':
      return 'var(--accent-teal)';
    default:
      return 'var(--ink-secondary)';
  }
}

export function IpcFlowGraphView({
  packets,
  selectedPacketNo,
  currentTick,
  draggingFault,
  onSelectPacket,
  onOpenInDissector,
  onTriggerNodeFault,
}: IpcFlowGraphViewProps) {
  const [windowMode, setWindowMode] = useState<'impact' | 'milestones'>('impact');

  const flowPackets = useMemo(() => {
    // Prioritize critical/warn/ability/signal/procmgr events BEFORE downsampling large 50k+ .kev captures!
    const nonSched = packets.filter((p) => p.proto !== 'SCHED');
    let sourcePool = nonSched;
    if (nonSched.length > 1500) {
      const critFirst = nonSched.filter(
        (p) => p.severity === 'crit' || p.errCode === 'EPERM' || p.errCode === 'ESRCH' || p.proto === 'SIGNAL',
      );
      const otherPrio = nonSched.filter(
        (p) =>
          p.severity === 'warn' ||
          p.proto === 'ABILITY' ||
          p.proto === 'PROCMGR' ||
          (p.tick >= 18 && p.tick <= 28 && p.severity !== 'nominal'),
      );
      const sampled = nonSched.filter((_, idx) => idx % Math.max(1, Math.floor(nonSched.length / 60)) === 0);
      const dedup = new Map<number, QnxTracePacket>();
      for (const p of [...critFirst.slice(0, 60), ...otherPrio.slice(0, 30), ...sampled]) {
        if (!dedup.has(p.no)) dedup.set(p.no, p);
        if (dedup.size >= 110) break;
      }
      sourcePool = Array.from(dedup.values()).sort((a, b) => a.no - b.no);
    }

    if (windowMode === 'milestones') {
      return sourcePool
        .filter(
          (p) =>
            p.severity !== 'nominal' ||
            p.tick === 1 ||
            p.tick === 18 ||
            p.tick === 74 ||
            p.tick === 75 ||
            p.op.includes('WAIT_STATUS') ||
            p.op.includes('WAIT_MOTOR'),
        )
        .slice(0, 80);
    }

    const minTraceTick = sourcePool[0]?.tick ?? 1;
    const maxTraceTick = sourcePool[sourcePool.length - 1]?.tick ?? currentTick;
    const focusTick = Math.min(Math.max(currentTick, minTraceTick), maxTraceTick);
    const minT = focusTick >= 16 && focusTick <= 34 && maxTraceTick >= 26 ? 18 : Math.max(minTraceTick, focusTick - 4);
    const maxT = focusTick >= 16 && focusTick <= 34 && maxTraceTick >= 26 ? 28 : Math.min(maxTraceTick, minT + 10);
    const keyPipelineTicks = new Set([minT, 18, 22, 23, 26, 27, focusTick]);

    return sourcePool
      .filter((p) => {
        if (p.tick < minT || p.tick > maxT) return false;
        if (p.severity !== 'nominal' || p.proto === 'ABILITY' || p.proto === 'PULSE' || p.proto === 'SIGNAL' || p.proto === 'PROCMGR' || p.proto === 'MONO') {
          return true;
        }
        if (!keyPipelineTicks.has(p.tick)) return false;
        if (p.tick === 18) return p.op.includes('SET_SCAN') || p.op.includes('SET_CMD') || p.op.includes('SET_TORQUE') || p.op.includes('WAIT_STATUS');
        return p.op.includes('WAIT_STATUS') || p.op.includes('WAIT_MOTOR') || p.op.includes('SET_CMD');
      })
      .slice(0, 80);
  }, [packets, windowMode, currentTick]);

  const selectedPacket = useMemo(() => {
    if (selectedPacketNo !== null) {
      const m = flowPackets.find((p) => p.no === selectedPacketNo) ?? packets.find((p) => p.no === selectedPacketNo);
      if (m) return m;
    }
    return flowPackets.find((p) => p.severity === 'crit' || p.severity === 'warn') ?? flowPackets[0] ?? null;
  }, [flowPackets, packets, selectedPacketNo]);

  const headerH = 54;
  const rowH = 32;
  const svgW = 1216;
  const svgH = Math.max(270, headerH + flowPackets.length * rowH + 22);

  return (
    <div
      className="ws-flow-shell"
      onDragOver={(e) => {
        if (draggingFault || e.dataTransfer.types.includes('text/aegis-fault')) {
          e.preventDefault();
        }
      }}
    >
      <div className="ws-flow-toolbar">
        <div className="ws-flow-tabs">
          <button
            type="button"
            className={`pill-btn subtle ${windowMode === 'impact' ? 'active-pill' : ''}`}
            onClick={() => setWindowMode('impact')}
          >
            Impact &amp; Active Window
          </button>
          <button
            type="button"
            className={`pill-btn subtle ${windowMode === 'milestones' ? 'active-pill' : ''}`}
            onClick={() => setWindowMode('milestones')}
          >
            Full Trace Milestones
          </button>
          <span className="muted-caption">Click any ECU node header or drop a fault chip to inject</span>
        </div>

        <div className="ws-flow-legend">
          <span><i className="fl-dot nominal" /> Nominal IPC</span>
          <span><i className="fl-dot allow" /> AEB / Torque Cut / Respawn</span>
          <span><i className="fl-dot warn" /> Watchdog / Pulse</span>
          <span><i className="fl-dot crit" /> EPERM / Signal / Mono Fail</span>
        </div>
      </div>

      <div className="ws-flow-canvas-scroll">
        {flowPackets.length === 0 ? (
          <div className="ws-empty-subpane" style={{ padding: '24px 16px' }}>
            No IPC events matched the active {windowMode === 'impact' ? 'Impact Window' : 'Milestones'} view. Switch to Full Trace Milestones or inject a fault above.
          </div>
        ) : null}
        <svg className="ws-flow-svg" viewBox={`0 0 ${svgW} ${svgH}`} role="img" aria-label="QNX 5-ECU IPC sequence flow graph">
          <defs>
            {(['nominal', 'allow', 'warn', 'crit'] as const).map((sev) => {
              const col = colorForSeverity(sev);
              return (
                <marker
                  key={sev}
                  id={`arrow-${sev}`}
                  viewBox="0 0 10 10"
                  refX="8.5"
                  refY="5"
                  markerWidth="6.5"
                  markerHeight="6.5"
                  orient="auto-start-reverse"
                >
                  <path d="M 1 1 L 9 5 L 1 9 z" fill={col} />
                </marker>
              );
            })}
          </defs>

          {/* Vertical Process Lifelines + Interactive/Droppable Column Headers */}
          {COLUMNS.map((col) => (
            <g
              key={col.id}
              style={{ cursor: col.faultHint || col.isMono ? 'pointer' : 'default' }}
              onClick={() => {
                if ((col.faultHint || col.isMono) && onTriggerNodeFault) {
                  onTriggerNodeFault(col.id);
                }
              }}
              onDragOver={(e) => {
                if (col.id !== 'guardian') {
                  e.preventDefault();
                }
              }}
              onDrop={(e) => {
                e.preventDefault();
                const dropped = (e.dataTransfer.getData('text/aegis-fault') as FaultChipId) || draggingFault || undefined;
                onTriggerNodeFault?.(col.id, dropped);
              }}
            >
              <title>
                {col.faultHint || col.isMono
                  ? `Click or drop fault chip onto ${col.label} (${col.sub})`
                  : `${col.label} (${col.sub})`}
              </title>
              <rect
                x={col.x - 74}
                y={8}
                width={148}
                height={42}
                rx={9}
                className={`flow-col-box ${col.isMono ? 'mono-col' : ''}`}
              />
              <text x={col.x} y={25} textAnchor="middle" className="flow-col-title">
                {col.label}
              </text>
              <text x={col.x} y={40} textAnchor="middle" className="flow-col-sub mono">
                {col.sub}
              </text>
              <line
                x1={col.x}
                y1={52}
                x2={col.x}
                y2={svgH - 12}
                className={`flow-lifeline ${col.isMono ? 'mono-line' : ''}`}
              />
            </g>
          ))}

          {/* Divider separating QNX 5-ECU domain from Monolithic Baseline */}
          <line x1={1028} y1={10} x2={1028} y2={svgH - 10} className="flow-arch-split" />

          {/* Directional Message Arrows */}
          {flowPackets.map((pkt, idx) => {
            const y = headerH + 22 + idx * rowH;
            const srcCol = resolveColumnIndex(pkt.src, pkt.arch);
            let dstCol = resolveColumnIndex(pkt.dst, pkt.arch);
            if (pkt.proto === 'PROCMGR' && pkt.dst.includes('lidar')) dstCol = 1;
            if (pkt.proto === 'PROCMGR' && pkt.dst.includes('planner')) dstCol = 2;
            if (pkt.proto === 'PROCMGR' && pkt.dst.includes('motor')) dstCol = 3;

            const x1 = COLUMNS[srcCol].x;
            const x2 = COLUMNS[dstCol].x;
            const isSelf = srcCol === dstCol;
            const color = colorForSeverity(pkt.severity);
            const isSel = selectedPacket?.no === pkt.no;
            const isEperm = pkt.errCode === 'EPERM';
            const rawShort =
              isEperm
                ? `X EPERM ${pkt.dst.includes('motor') ? 'SET_TORQUE' : 'SET_CMD'} (u${pkt.srcUid})`
                : pkt.proto === 'SIGNAL'
                  ? `X ${pkt.op}`
                  : pkt.proto === 'PULSE' && pkt.severity === 'warn'
                    ? `[WDT] ${pkt.dst.includes('motor') ? 'Motor Cut 0Nm' : '35ms AEB Hold'}`
                    : pkt.proto === 'PROCMGR' && pkt.severity === 'warn'
                      ? `Respawn pid=${pkt.dstPid ?? ''}`
                      : pkt.proto === 'MONO'
                        ? `X ${pkt.op}`
                        : pkt.op.replace(/\s*\(Reply\)/, '');
            const shortLabel = rawShort.length > 34 ? `${rawShort.slice(0, 33)}…` : rawShort;

            const labelW = Math.min(248, Math.max(114, shortLabel.length * 6.8 + 20));
            const rawMid = (x1 + x2) / 2;
            const epermShift = isEperm && Math.abs(x2 - x1) < labelW + 46 ? (x1 < x2 ? -22 : 22) : 0;
            const midX = isSelf
              ? Math.min(svgW - labelW / 2 - 12, x1 + 48 + labelW / 2)
              : Math.max(88 + labelW / 2, Math.min(svgW - labelW / 2 - 12, rawMid + epermShift));

            return (
              <g
                key={pkt.no}
                className={`flow-row-group ${isSel ? 'selected' : ''}`}
                onClick={() => onSelectPacket(pkt)}
              >
                <title>{`#${pkt.no} T${pkt.tick} ${pkt.src} -> ${pkt.dst} | ${pkt.op} (${pkt.errCode}) | ${pkt.info}`}</title>
                <rect x={8} y={y - 16} width={svgW - 16} height={rowH - 2} rx={6} className="flow-row-hit" />
                <text x={18} y={y + 3} className="flow-tick-tag mono">
                  T{pkt.tick}
                </text>

                {isSelf ? (
                  <path
                    d={`M ${x1} ${y - 6} C ${x1 + 44} ${y - 10}, ${x1 + 44} ${y + 10}, ${x1 + 5} ${y + 6}`}
                    fill="none"
                    stroke={color}
                    strokeWidth={isSel ? 2.4 : 1.7}
                    markerEnd={`url(#arrow-${pkt.severity})`}
                  />
                ) : isEperm ? (
                  <>
                    <line
                      x1={x1}
                      y1={y}
                      x2={x2 + (x2 > x1 ? -14 : 14)}
                      y2={y}
                      stroke={color}
                      strokeWidth={2.2}
                      strokeDasharray="4 3"
                    />
                    <circle cx={x2 + (x2 > x1 ? -10 : 10)} cy={y} r={7} fill="#ef4444" />
                    <text
                      x={x2 + (x2 > x1 ? -10 : 10)}
                      y={y + 3.5}
                      textAnchor="middle"
                      fill="#ffffff"
                      fontSize="9.5"
                      fontWeight="700"
                    >
                      ×
                    </text>
                  </>
                ) : (
                  <line
                    x1={x1}
                    y1={y}
                    x2={x2 + (x2 > x1 ? -4 : 4)}
                    y2={y}
                    stroke={color}
                    strokeWidth={isSel ? 2.4 : pkt.severity === 'nominal' ? 1.25 : 1.9}
                    markerEnd={`url(#arrow-${pkt.severity})`}
                  />
                )}

                <rect
                  x={midX - labelW / 2}
                  y={y - 14}
                  width={labelW}
                  height={16}
                  rx={5}
                  className={`flow-label-bg ${pkt.severity}`}
                />
                <text x={midX} y={y - 2.5} textAnchor="middle" fill={color} className="flow-arrow-label mono">
                  {shortLabel}
                </text>
              </g>
            );
          })}
        </svg>
      </div>

      {selectedPacket && (
        <div className="ws-flow-footer">
          <div className="ws-flow-selected mono">
            <span className={`ws-proto-badge p-${selectedPacket.proto.toLowerCase()}`}>{selectedPacket.proto}</span>
            <span>#{selectedPacket.no} · T{selectedPacket.tick}</span>
            <span>{selectedPacket.src} → {selectedPacket.dst}</span>
            <span className="flow-footer-info">{selectedPacket.info}</span>
          </div>
          <button
            type="button"
            className="pill-btn subtle"
            onClick={() => onOpenInDissector(selectedPacket)}
          >
            <span>Inspect Struct Bytes</span>
            <ArrowUpRight size={12} />
          </button>
        </div>
      )}
    </div>
  );
}
