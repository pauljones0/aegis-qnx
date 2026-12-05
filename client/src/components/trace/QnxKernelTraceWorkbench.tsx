import {
  Activity,
  Binary,
  Download,
  FileSpreadsheet,
  GitBranch,
  Maximize2,
  Minimize2,
  ShieldCheck,
  Terminal,
  X,
} from 'lucide-react';
import { exportPacketsToCsv, type QnxTracePacket } from '../../data/qnxDissector';
import type { EvidenceData, TelemetryFrame } from '../../types';
import { CryptographicProofView } from './CryptographicProofView';
import { IpcFlowGraphView } from './IpcFlowGraphView';
import { PacketDissectorView } from './PacketDissectorView';
import { SchedulerTimelineView } from './SchedulerTimelineView';

export type TraceViewId = 'packets' | 'flow' | 'sched' | 'proof';
export type TraceLayoutMode = 'split' | 'full';

interface QnxKernelTraceWorkbenchProps {
  open: boolean;
  layout: TraceLayoutMode;
  view: TraceViewId;
  evidence: EvidenceData | null;
  frames: TelemetryFrame[];
  frame: TelemetryFrame | null;
  currentIndex: number;
  packets: QnxTracePacket[];
  selectedPacketNo: number | null;
  followPlayhead: boolean;
  filterExpr: string;
  onLayoutChange: (layout: TraceLayoutMode) => void;
  onViewChange: (view: TraceViewId) => void;
  onSelectPacket: (pkt: QnxTracePacket) => void;
  onFollowPlayheadChange: (follow: boolean) => void;
  onFilterChange: (expr: string) => void;
  onSeek: (frameIdx: number) => void;
  onClose: () => void;
}

export function QnxKernelTraceWorkbench({
  open,
  layout,
  view,
  evidence,
  frames,
  frame,
  currentIndex,
  packets,
  selectedPacketNo,
  followPlayhead,
  filterExpr,
  onLayoutChange,
  onViewChange,
  onSelectPacket,
  onFollowPlayheadChange,
  onFilterChange,
  onSeek,
  onClose,
}: QnxKernelTraceWorkbenchProps) {
  if (!open) return null;

  const handleDownloadCsv = () => {
    const csv = exportPacketsToCsv(packets);
    const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `aegis-qnx-trace-${frame?.scenario ?? 'capture'}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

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
      packetCount: packets.length,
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

  const alertCount = packets.filter((p) => p.severity === 'crit' || p.severity === 'warn').length;

  return (
    <section
      className={`trace-workbench layout-${layout}`}
      role="region"
      aria-label="QNX 8.0 Kernel Trace Debugger"
    >
      {/* Workbench Header */}
      <div className="trace-wb-head">
        <div className="trace-wb-title-group">
          <Terminal size={15} className="accent-teal-icon" />
          <strong>QNX 8.0 Kernel Trace</strong>
          <span className="ws-head-badge mono">
            {packets.length} frames · {alertCount} kernel alerts
          </span>
          {frame && (
            <span className="ws-head-tick mono">
              T{frame.tick} ({frame.t_sec.toFixed(2)}s)
            </span>
          )}
        </div>

        <nav className="trace-wb-tabs" role="tablist" aria-label="Debugger views">
          <button
            type="button"
            role="tab"
            aria-selected={view === 'packets'}
            className={`wb-tab ${view === 'packets' ? 'active' : ''}`}
            onClick={() => onViewChange('packets')}
          >
            <Binary size={13} />
            <span>Packet Dissector</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'flow'}
            className={`wb-tab ${view === 'flow' ? 'active' : ''}`}
            onClick={() => onViewChange('flow')}
          >
            <GitBranch size={13} />
            <span>IPC Flow Graph</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'sched'}
            className={`wb-tab ${view === 'sched' ? 'active' : ''}`}
            onClick={() => onViewChange('sched')}
          >
            <Activity size={13} />
            <span>Scheduler &amp; AEB</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'proof'}
            className={`wb-tab ${view === 'proof' ? 'active' : ''}`}
            onClick={() => onViewChange('proof')}
          >
            <ShieldCheck size={13} />
            <span>Cryptographic Proof</span>
          </button>
        </nav>

        <div className="trace-wb-actions">
          <button
            type="button"
            className="pill-btn subtle"
            onClick={() => onLayoutChange(layout === 'split' ? 'full' : 'split')}
            title={layout === 'split' ? 'Expand workbench to full screen' : 'Dock bottom split below 3D viewport'}
          >
            {layout === 'split' ? <Maximize2 size={12} /> : <Minimize2 size={12} />}
            <span>{layout === 'split' ? 'Full View' : 'Split 3D'}</span>
          </button>

          <button type="button" className="pill-btn subtle" onClick={handleDownloadCsv} title="Export dissected trace to CSV">
            <FileSpreadsheet size={12} />
            <span>CSV</span>
          </button>

          <button type="button" className="pill-btn subtle" onClick={handleDownloadAudit} title="Export ISO 26262 audit JSON">
            <Download size={12} />
            <span>Audit</span>
          </button>

          <button
            type="button"
            className="pill-btn subtle"
            onClick={onClose}
            aria-label="Close kernel trace debugger"
          >
            <X size={13} />
            <span>Close</span>
          </button>
        </div>
      </div>

      {/* Active Debugger Body */}
      <div className="trace-wb-body">
        {view === 'packets' ? (
          <PacketDissectorView
            packets={packets}
            selectedPacketNo={selectedPacketNo}
            followPlayhead={followPlayhead}
            filterExpr={filterExpr}
            onSelectPacket={(pkt) => {
              onSelectPacket(pkt);
              onSeek(pkt.frameIndex);
            }}
            onFollowPlayheadChange={onFollowPlayheadChange}
            onFilterChange={onFilterChange}
          />
        ) : view === 'flow' ? (
          <IpcFlowGraphView
            packets={packets}
            selectedPacketNo={selectedPacketNo}
            currentTick={frame?.tick ?? 22}
            onSelectPacket={(pkt) => {
              onSelectPacket(pkt);
              onSeek(pkt.frameIndex);
            }}
            onOpenInDissector={(pkt) => {
              onSelectPacket(pkt);
              onSeek(pkt.frameIndex);
              onViewChange('packets');
            }}
          />
        ) : view === 'sched' ? (
          <SchedulerTimelineView
            frames={frames}
            frame={frame}
            currentIndex={currentIndex}
            onSeek={onSeek}
          />
        ) : (
          <CryptographicProofView evidence={evidence} />
        )}
      </div>
    </section>
  );
}
