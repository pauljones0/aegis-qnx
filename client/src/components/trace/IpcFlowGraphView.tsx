import { useMemo, useRef, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import type { QnxTracePacket, TraceSeverity } from '../../data/qnxDissector';
import type { FaultChipId } from '../../types';

interface IpcFlowGraphViewProps {
  packets: QnxTracePacket[];
  selectedPacketNo: number | null;
  currentTick: number;
  isActiveView?: boolean;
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
  { id: 'planner', label: 'aegis-planner', sub: 'p14 · u102 · path-plan', x: 436, faultHint: 'segv_planner' },
  { id: 'motor', label: 'aegis-motor', sub: 'p17 · u105 · inverter', x: 604, faultHint: 'rogue_motor' },
  { id: 'brake', label: 'aegis-brake', sub: 'p18 · u103 · actuator', x: 772, faultHint: 'rogue_brake' },
  { id: 'infotainment', label: 'aegis-infotainment', sub: 'p10 · u200 · media/ui', x: 940, faultHint: 'cpu_flood' },
  { id: 'mono', label: 'aegis-mono', sub: 'p10 · u104 · fused', x: 1118, isMono: true },
];

function resolveColumnIndex(endpoint: string, fallbackArch: 'qnx' | 'mono', columns: SwimlaneColumn[]): number {
  const lower = endpoint.toLowerCase();
  const exact = columns.findIndex((column) => lower === column.label.toLowerCase() || lower.includes(column.label.toLowerCase()));
  if (exact >= 0) return exact;
  if (columns !== COLUMNS) return fallbackArch === 'mono' ? columns.findIndex((column) => column.isMono) : 0;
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

const EMPTY_FLOW_PACKETS: QnxTracePacket[] = [];

export function IpcFlowGraphView({
  packets,
  selectedPacketNo,
  currentTick,
  isActiveView = true,
  draggingFault,
  onSelectPacket,
  onOpenInDissector,
  onTriggerNodeFault,
}: IpcFlowGraphViewProps) {
  const [windowMode, setWindowMode] = useState<'impact' | 'milestones'>('impact');
  const [hoverColId, setHoverColId] = useState<string | null>(null);
  const frozenPacketsRef = useRef(packets);
  const frozenTickRef = useRef(currentTick);
  if (isActiveView) {
    frozenPacketsRef.current = packets;
    frozenTickRef.current = currentTick;
  }
  const activePackets = frozenPacketsRef.current;
  const activeTick = frozenTickRef.current;
  const columns = useMemo<SwimlaneColumn[]>(() => {
    const hasAegis = activePackets.some((packet) => /aegis|\/dev\/aegis|monolithic/i.test(`${packet.src} ${packet.dst}`));
    if (hasAegis || activePackets.length === 0) return COLUMNS;
    const labels: string[] = [];
    const seen = new Set<string>();
    for (const packet of activePackets) {
      for (const raw of [packet.src, packet.dst]) {
        const label = raw.replace(/\s*\([^)]*\)/g, '').trim() || (packet.arch === 'mono' ? 'monolithic' : 'kernel');
        const key = label.toLowerCase();
        if (!seen.has(key)) {
          seen.add(key);
          labels.push(label);
        }
      }
    }
    return labels.slice(0, 10).map((label, index) => {
      const sample = activePackets.find((packet) => packet.src.replace(/\s*\([^)]*\)/g, '').trim() === label || packet.dst.replace(/\s*\([^)]*\)/g, '').trim() === label);
      return {
        id: `trace-node-${index}`,
        label,
        sub: sample ? `u${sample.srcUid} · ${sample.proto}` : 'trace process',
        x: 100 + index * 168,
        isMono: sample?.arch === 'mono',
      };
    });
  }, [activePackets]);

  const flowPackets = useMemo(() => {
    if (activePackets.length === 0) return EMPTY_FLOW_PACKETS;
    const nonSched = activePackets.filter((p) => p.proto !== 'SCHED');
    const minTraceTick = nonSched[0]?.tick ?? 1;
    const maxTraceTick = nonSched[nonSched.length - 1]?.tick ?? activeTick;
    let windowed: QnxTracePacket[];
    if (windowMode === 'milestones') {
      windowed = nonSched.filter((p) =>
        p.severity !== 'nominal' || p.tick === 1 || p.tick === 18 || p.tick === 74 || p.tick === 75 ||
        p.op.includes('WAIT_STATUS') || p.op.includes('WAIT_MOTOR'),
      );
    } else {
      const focusTick = Math.min(Math.max(activeTick, minTraceTick), maxTraceTick);
      const minT = focusTick >= 16 && focusTick <= 34 && maxTraceTick >= 26 ? 18 : Math.max(minTraceTick, focusTick - 4);
      const maxT = focusTick >= 16 && focusTick <= 34 && maxTraceTick >= 26 ? 28 : Math.min(maxTraceTick, minT + 10);
      const keyPipelineTicks = new Set([minT, 18, 22, 23, 26, 27, focusTick]);
      windowed = nonSched.filter((p) => {
        if (p.tick < minT || p.tick > maxT) return false;
        if (p.severity !== 'nominal' || p.proto === 'ABILITY' || p.proto === 'PULSE' || p.proto === 'SIGNAL' || p.proto === 'PROCMGR' || p.proto === 'MONO') return true;
        if (!keyPipelineTicks.has(p.tick)) return false;
        if (p.tick === 18) return p.op.includes('SET_SCAN') || p.op.includes('SET_CMD') || p.op.includes('SET_TORQUE') || p.op.includes('WAIT_STATUS');
        return p.op.includes('WAIT_STATUS') || p.op.includes('WAIT_MOTOR') || p.op.includes('SET_CMD');
      });
    }
    if (windowed.length <= 80) return windowed;
    const selected = new Map<number, QnxTracePacket>();
    for (const packet of windowed) {
      if (
        (packet.severity === 'crit' || packet.errCode === 'EPERM' || packet.errCode === 'ESRCH' || packet.proto === 'SIGNAL') &&
        selected.size < 45
      ) {
        selected.set(packet.no, packet);
      }
    }
    for (const packet of windowed) {
      if (
        (packet.severity === 'warn' || packet.proto === 'ABILITY' || packet.proto === 'PROCMGR') &&
        selected.size < 65
      ) {
        selected.set(packet.no, packet);
      }
    }
    const step = Math.max(1, Math.floor(windowed.length / 80));
    for (let i = 0; i < windowed.length && selected.size < 80; i += step) {
      selected.set(windowed[i].no, windowed[i]);
    }
    return Array.from(selected.values()).sort((a, b) => a.no - b.no).slice(0, 80);
  }, [activePackets, windowMode, activeTick]);

  const selectedPacket = useMemo(() => {
    if (selectedPacketNo !== null) {
      const m = flowPackets.find((p) => p.no === selectedPacketNo) ?? activePackets.find((p) => p.no === selectedPacketNo);
      if (m) return m;
    }
    return flowPackets.find((p) => p.severity === 'crit' || p.severity === 'warn') ?? flowPackets[0] ?? null;
  }, [flowPackets, activePackets, selectedPacketNo]);

  const headerH = 0;
  const rowH = 38;
  const svgW = Math.max(columns === COLUMNS ? 1216 : 760, (columns[columns.length - 1]?.x ?? 100) + 100);
  const svgH = Math.max(270, headerH + flowPackets.length * rowH + 26);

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
        ) : (
          <>
            <div className="flow-sticky-head" style={{ width: '100%', minWidth: svgW }} aria-label="IPC process swimlanes">
              {columns.map((col) => (
                <button
                  key={col.id}
                  type="button"
                  className={`flow-col-button ${col.isMono ? 'mono-col' : ''} ${hoverColId === col.id ? 'drop-hover' : ''}`}
                  style={{
                    left: `${((col.x - 74) / svgW) * 100}%`,
                    width: `${(148 / svgW) * 100}%`,
                  }}
                  title={col.faultHint || col.isMono ? `Click or drop a fault on ${col.label}` : `Select latest event for ${col.label}`}
                  onClick={() => {
                    if ((col.faultHint || col.isMono) && onTriggerNodeFault) {
                      onTriggerNodeFault(col.id);
                      return;
                    }
                    const related = flowPackets.find((packet) => packet.src.includes(col.label) || packet.dst.includes(col.label));
                    if (related) onSelectPacket(related);
                  }}
                  onDragEnter={() => {
                    if (col.id !== 'guardian') setHoverColId(col.id);
                  }}
                  onDragOver={(event) => {
                    if (col.id !== 'guardian') event.preventDefault();
                  }}
                  onDragLeave={(event) => {
                    if (!event.currentTarget.contains(event.relatedTarget as Node)) {
                      setHoverColId((cur) => (cur === col.id ? null : cur));
                    }
                  }}
                  onDrop={(event) => {
                    event.preventDefault();
                    setHoverColId(null);
                    const dropped = (event.dataTransfer.getData('text/aegis-fault') as FaultChipId) || draggingFault || undefined;
                    if (dropped) onTriggerNodeFault?.(col.id, dropped);
                  }}
                >
                  <span className="flow-col-title">{col.label}</span>
                  <span className="flow-col-sub mono">{col.sub}</span>
                </button>
              ))}
            </div>
            <svg
              className="ws-flow-svg"
              viewBox={`0 0 ${svgW} ${svgH}`}
              style={{ minWidth: svgW }}
              role="group"
              aria-label={columns === COLUMNS ? 'QNX 5-ECU IPC sequence flow graph' : 'Trace-derived IPC sequence flow graph'}
            >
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

              {/* Vertical Process Lifelines */}
              {columns.map((col) => (
                <g key={col.id}>
                  <title>
                    {col.faultHint || col.isMono
                      ? `Click or drop fault chip onto ${col.label} (${col.sub})`
                      : `${col.label} (${col.sub})`}
                  </title>
                  <line
                    x1={col.x}
                    y1={4}
                    x2={col.x}
                    y2={svgH - 10}
                    className={`flow-lifeline ${col.isMono ? 'mono-line' : ''}`}
                  />
                </g>
              ))}

              {/* Divider separating QNX 5-ECU domain from Monolithic Baseline */}
              {columns === COLUMNS && (
                <line x1={1028} y1={4} x2={1028} y2={svgH - 10} className="flow-arch-split" />
              )}

              {/* Directional Message Arrows */}
              {flowPackets.map((pkt, idx) => {
                const y = headerH + 22 + idx * rowH;
                const srcCol = Math.max(0, Math.min(columns.length - 1, resolveColumnIndex(pkt.src, pkt.arch, columns)));
                let dstCol = Math.max(0, Math.min(columns.length - 1, resolveColumnIndex(pkt.dst, pkt.arch, columns)));
                if (columns === COLUMNS) {
                  if (pkt.proto === 'PROCMGR' && pkt.dst.includes('lidar')) dstCol = 1;
                  if (pkt.proto === 'PROCMGR' && pkt.dst.includes('planner')) dstCol = 2;
                  if (pkt.proto === 'PROCMGR' && pkt.dst.includes('motor')) dstCol = 3;
                }

                const x1 = columns[srcCol].x;
                const x2 = columns[dstCol].x;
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
                    role="button"
                    tabIndex={0}
                    aria-label={`Packet #${pkt.no} tick ${pkt.tick}: ${pkt.src} to ${pkt.dst}, ${shortLabel}`}
                    className={`flow-row-group ${isSel ? 'selected' : ''}`}
                    onClick={() => onSelectPacket(pkt)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter' || e.key === ' ') {
                        e.preventDefault();
                        onSelectPacket(pkt);
                      }
                    }}
                  >
                    <title>{`#${pkt.no} T${pkt.tick} ${pkt.src} -> ${pkt.dst} | ${pkt.op} (${pkt.errCode}) | ${pkt.info}`}</title>
                    <rect x={8} y={y - 16} width={svgW - 16} height={rowH - 2} rx={6} className="flow-row-hit" />
                    <text x={18} y={y + 9} className="flow-tick-tag mono">
                      T{pkt.tick}
                    </text>

                    {isSelf ? (
                      <path
                        d={`M ${x1} ${y} C ${x1 + 42} ${y - 4}, ${x1 + 42} ${y + 14}, ${x1 + 5} ${y + 10}`}
                        fill="none"
                        stroke={color}
                        strokeWidth={isSel ? 2.4 : 1.7}
                        markerEnd={`url(#arrow-${pkt.severity})`}
                      />
                    ) : isEperm ? (
                      <>
                        <line
                          x1={x1}
                          y1={y + 6}
                          x2={x2 + (x2 > x1 ? -14 : 14)}
                          y2={y + 6}
                          stroke={color}
                          strokeWidth={2.2}
                          strokeDasharray="4 3"
                        />
                        <circle cx={x2 + (x2 > x1 ? -10 : 10)} cy={y + 6} r={7} fill="#ef4444" />
                        <text
                          x={x2 + (x2 > x1 ? -10 : 10)}
                          y={y + 9.5}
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
                        y1={y + 6}
                        x2={x2 + (x2 > x1 ? -4 : 4)}
                        y2={y + 6}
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
          </>
        )}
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
