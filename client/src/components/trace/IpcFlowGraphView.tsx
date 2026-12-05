import { useMemo, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import type { QnxTracePacket, TraceSeverity } from '../../data/qnxDissector';

interface IpcFlowGraphViewProps {
  packets: QnxTracePacket[];
  selectedPacketNo: number | null;
  currentTick: number;
  onSelectPacket: (pkt: QnxTracePacket) => void;
  onOpenInDissector: (pkt: QnxTracePacket) => void;
}

interface SwimlaneColumn {
  id: string;
  label: string;
  sub: string;
  x: number;
  isMono?: boolean;
}

const COLUMNS: SwimlaneColumn[] = [
  { id: 'guardian', label: 'aegis-guardian', sub: 'p20 · u0 · root', x: 112 },
  { id: 'lidar', label: 'aegis-lidar', sub: 'p16 · u101 · resmgr', x: 292 },
  { id: 'planner', label: 'aegis-planner', sub: 'p14 · u102 · RNLI', x: 472 },
  { id: 'brake', label: 'aegis-brake', sub: 'p18 · u103 · actuator', x: 652 },
  { id: 'infotainment', label: 'aegis-infotainment', sub: 'p10 · u200 · R-LI', x: 832 },
  { id: 'mono', label: 'aegis-mono', sub: 'p10 · u104 · fused', x: 1012, isMono: true },
];

function resolveColumnIndex(endpoint: string, fallbackArch: 'qnx' | 'mono'): number {
  const lower = endpoint.toLowerCase();
  if (lower.includes('mono')) return 5;
  if (lower.includes('infotainment')) return 4;
  if (lower.includes('brake') || lower.includes('actuator') || lower.includes('timer')) return 3;
  if (lower.includes('planner')) return 2;
  if (lower.includes('lidar')) return 1;
  if (lower.includes('guardian') || lower.includes('procmgr') || lower.includes('injector')) return 0;
  return fallbackArch === 'mono' ? 5 : 0;
}

function colorForSeverity(sev: TraceSeverity): string {
  switch (sev) {
    case 'crit':
      return '#ef4444';
    case 'warn':
      return '#f59e0b';
    case 'allow':
      return '#14b8a6';
    default:
      return '#64748b';
  }
}

export function IpcFlowGraphView({
  packets,
  selectedPacketNo,
  currentTick,
  onSelectPacket,
  onOpenInDissector,
}: IpcFlowGraphViewProps) {
  const [windowMode, setWindowMode] = useState<'impact' | 'milestones'>('impact');

  const flowPackets = useMemo(() => {
    if (windowMode === 'milestones') {
      return packets.filter(
        (p) =>
          p.proto !== 'SCHED' &&
          (p.severity !== 'nominal' ||
            p.tick === 1 ||
            p.tick === 18 ||
            p.tick === 75 ||
            p.op.includes('WAIT_STATUS')),
      );
    }

    // Impact & recovery causal flow focused cleanly on T18 baseline + key fault/recovery ticks
    const minT = currentTick >= 16 && currentTick <= 34 ? 18 : Math.max(1, currentTick - 4);
    const maxT = currentTick >= 16 && currentTick <= 34 ? 28 : minT + 10;
    const keyPipelineTicks = new Set([minT, 18, 22, 23, 26, 27, currentTick]);
    return packets.filter((p) => {
      if (p.tick < minT || p.tick > maxT || p.proto === 'SCHED') return false;
      if (p.proto === 'ABILITY' || p.proto === 'PULSE' || p.proto === 'SIGNAL' || p.proto === 'PROCMGR' || p.proto === 'MONO') {
        return true;
      }
      if (!keyPipelineTicks.has(p.tick)) return false;
      if (p.tick === 18) return p.op.includes('SET_SCAN') || p.op.includes('SET_CMD') || p.op.includes('WAIT_STATUS');
      return p.op.includes('WAIT_STATUS');
    });
  }, [packets, windowMode, currentTick]);

  const selectedPacket = useMemo(() => {
    if (selectedPacketNo !== null) {
      const m = flowPackets.find((p) => p.no === selectedPacketNo) ?? packets.find((p) => p.no === selectedPacketNo);
      if (m) return m;
    }
    return flowPackets.find((p) => p.severity === 'crit' || p.severity === 'warn') ?? flowPackets[0] ?? null;
  }, [flowPackets, packets, selectedPacketNo]);

  const headerH = 54;
  const rowH = 31;
  const svgW = 1124;
  const svgH = Math.max(280, headerH + flowPackets.length * rowH + 22);

  return (
    <div className="ws-flow-shell">
      <div className="ws-flow-toolbar">
        <div className="ws-flow-tabs">
          <button
            type="button"
            className={`pill-btn subtle ${windowMode === 'impact' ? 'active-pill' : ''}`}
            onClick={() => setWindowMode('impact')}
          >
            {currentTick >= 16 && currentTick <= 34
              ? 'Impact & Recovery Window (T18–T30)'
              : `Active Window (around T${currentTick})`}
          </button>
          <button
            type="button"
            className={`pill-btn subtle ${windowMode === 'milestones' ? 'active-pill' : ''}`}
            onClick={() => setWindowMode('milestones')}
          >
            Full Trace Milestones (T1–T75)
          </button>
        </div>

        <div className="ws-flow-legend">
          <span><i className="fl-dot nominal" /> Nominal IPC</span>
          <span><i className="fl-dot allow" /> AEB / Restored</span>
          <span><i className="fl-dot warn" /> Watchdog / Respawn</span>
          <span><i className="fl-dot crit" /> EPERM / Signal / Mono Fail</span>
        </div>
      </div>

      <div className="ws-flow-canvas-scroll">
        <svg className="ws-flow-svg" viewBox={`0 0 ${svgW} ${svgH}`} role="img" aria-label="QNX IPC sequence flow graph">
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
          {COLUMNS.map((col) => (
            <g key={col.id}>
              <rect
                x={col.x - 76}
                y={8}
                width={152}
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

          {/* Divider separating QNX columns from Monolithic Baseline */}
          <line x1={922} y1={10} x2={922} y2={svgH - 10} className="flow-arch-split" />

          {/* Directional Message Arrows */}
          {flowPackets.map((pkt, idx) => {
            const y = headerH + 22 + idx * rowH;
            const srcCol = resolveColumnIndex(pkt.src, pkt.arch);
            let dstCol = resolveColumnIndex(pkt.dst, pkt.arch);
            if (pkt.proto === 'PROCMGR' && pkt.dst.includes('lidar')) dstCol = 1;
            if (pkt.proto === 'PROCMGR' && pkt.dst.includes('planner')) dstCol = 2;

            const x1 = COLUMNS[srcCol].x;
            const x2 = COLUMNS[dstCol].x;
            const isSelf = srcCol === dstCol;
            const color = colorForSeverity(pkt.severity);
            const isSel = selectedPacket?.no === pkt.no;
            const isEperm = pkt.errCode === 'EPERM';
            const shortLabel =
              isEperm
                ? `✕ EPERM SET_CMD (u${pkt.srcUid})`
                : pkt.proto === 'SIGNAL'
                  ? `✕ ${pkt.op}`
                  : pkt.proto === 'PULSE' && pkt.severity === 'warn'
                    ? `⏱ 35ms Watchdog AEB 100%`
                    : pkt.proto === 'PROCMGR' && pkt.severity === 'warn'
                      ? `↻ Respawn pid=${pkt.dstPid ?? ''}`
                      : pkt.proto === 'MONO'
                        ? `✕ ${pkt.op}`
                        : pkt.op.replace(/\s*\(Reply\)/, '');

            const midX = isSelf ? x1 + 42 : (x1 + x2) / 2;
            const labelW = Math.min(230, Math.max(108, shortLabel.length * 6.5 + 18));

            return (
              <g
                key={pkt.no}
                className={`flow-row-group ${isSel ? 'selected' : ''}`}
                onClick={() => onSelectPacket(pkt)}
              >
                <rect x={8} y={y - 16} width={svgW - 16} height={rowH - 2} rx={6} className="flow-row-hit" />
                <text x={18} y={y + 3} className="flow-tick-tag mono">
                  T{pkt.tick}
                </text>

                {isSelf ? (
                  <path
                    d={`M ${x1} ${y - 6} C ${x1 + 54} ${y - 10}, ${x1 + 54} ${y + 10}, ${x1 + 4} ${y + 6}`}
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
                      x2={x2 + 14}
                      y2={y}
                      stroke={color}
                      strokeWidth={2.2}
                      strokeDasharray="4 3"
                    />
                    <circle cx={x2 + 10} cy={y} r={7} fill="#ef4444" />
                    <text x={x2 + 10} y={y + 3.5} textAnchor="middle" fill="#ffffff" fontSize="9.5" fontWeight="700">
                      ✕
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

                {/* Pill backdrop behind label so vertical lifelines never cut text */}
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
