import { useMemo } from 'react';
import {
  Activity,
  Binary,
  Download,
  FileCode2,
  FileSpreadsheet,
  FlaskConical,
  GitBranch,
  Maximize2,
  Minimize2,
  ShieldCheck,
  Sparkles,
  Terminal,
} from 'lucide-react';
import type { QnxTracePacket } from '../../data/qnxDissector';
import type { PolicyEvaluation } from '../../../../shared/policySandbox';
import type {
  EvidenceData,
  FaultChipId,
  InjectedCommandSpec,
  ScenarioId,
  TargetConnectionMode,
  TargetConnectionStatus,
  TelemetryFrame,
} from '../../types';
import { AiForensicsView } from './AiForensicsView';
import { CryptographicProofView } from './CryptographicProofView';
import { DebuggerCliBar } from './DebuggerCliBar';
import { FaultInjectorBar } from './FaultInjectorBar';
import { IpcFlowGraphView } from './IpcFlowGraphView';
import { PacketDissectorView } from './PacketDissectorView';
import { PolicySandboxView } from './PolicySandboxView';
import { SchedulerTimelineView } from './SchedulerTimelineView';

export type TraceViewId = 'packets' | 'flow' | 'sched' | 'copilot' | 'policy' | 'proof';
export type TraceLayoutMode = 'split' | 'full';

interface QnxKernelTraceWorkbenchProps {
  open: boolean;
  layout: TraceLayoutMode;
  view: TraceViewId;
  scenario: ScenarioId;
  evidence: EvidenceData | null;
  frames: TelemetryFrame[];
  frame: TelemetryFrame | null;
  currentIndex: number;
  packets: QnxTracePacket[];
  selectedPacketNo: number | null;
  followPlayhead: boolean;
  filterExpr: string;
  stagedFaults: FaultChipId[];
  draggingFault: FaultChipId | null;
  targetStatus: TargetConnectionStatus;
  traceSource: 'fused' | 'live_ipc' | 'raw_kev' | 'uploaded_trace';
  traceSourceLabel: string;
  traceLoading: boolean;
  traceEpoch?: number;
  brushedRange?: [number, number] | null;
  onStartSplitterDrag?: (clientY: number) => void;
  onBrushTickRange?: (range: [number, number] | null) => void;
  onLayoutChange: (layout: TraceLayoutMode) => void;
  onViewChange: (view: TraceViewId) => void;
  onSelectPacket: (pkt: QnxTracePacket) => void;
  onFollowPlayheadChange: (follow: boolean) => void;
  onFilterChange: (expr: string) => void;
  onSeek: (frameIdx: number) => void;
  onDraggingFaultChange: (fault: FaultChipId | null) => void;
  onAddStagedFault: (fault: FaultChipId) => void;
  onRemoveStagedFault: (fault: FaultChipId) => void;
  onClearStage: () => void;
  onTriggerFaults: (faults: FaultChipId[], labelOverride?: string) => Promise<void>;
  onInjectCommand: (spec: InjectedCommandSpec) => Promise<string>;
  onSwitchTraceSource: (kind: 'fused' | 'live_ipc' | 'raw_kev') => Promise<void>;
  onConnectTarget: (opts: {
    mode: TargetConnectionMode;
    host?: string;
    port?: number;
    user?: string;
  }) => Promise<TargetConnectionStatus>;
  onPullLiveKev: (seconds?: number) => Promise<number>;
  onImportTraceFile: (file: File) => Promise<string>;
  onExportTrace: (kind: 'pcapng' | 'csv' | 'lua' | 'audit' | 'kev') => void;
  onRunPolicyExperiment: (evaluation: PolicyEvaluation) => Promise<string>;
  policyExperimentLabel: string | null;
  sessionMode: 'live_qnx' | 'verified_replay' | 'interactive_sandbox';
}

export function QnxKernelTraceWorkbench({
  open,
  layout,
  view,
  scenario,
  evidence,
  frames,
  frame,
  currentIndex,
  packets,
  selectedPacketNo,
  followPlayhead,
  filterExpr,
  stagedFaults,
  draggingFault,
  targetStatus,
  traceSource,
  traceSourceLabel,
  traceLoading,
  traceEpoch = 0,
  brushedRange,
  onStartSplitterDrag,
  onBrushTickRange,
  onLayoutChange,
  onViewChange,
  onSelectPacket,
  onFollowPlayheadChange,
  onFilterChange,
  onSeek,
  onDraggingFaultChange,
  onAddStagedFault,
  onRemoveStagedFault,
  onClearStage,
  onTriggerFaults,
  onInjectCommand,
  onSwitchTraceSource,
  onConnectTarget,
  onPullLiveKev,
  onImportTraceFile,
  onExportTrace,
  onRunPolicyExperiment,
  policyExperimentLabel,
  sessionMode,
}: QnxKernelTraceWorkbenchProps) {
  const alertCount = useMemo(
    () => packets.filter((p) => p.severity === 'crit' || p.severity === 'warn').length,
    [packets],
  );

  if (!open) return null;

  const mapNodeToFault = (nodeId: string, dropped?: FaultChipId): FaultChipId => {
    if (dropped) return dropped;
    switch (nodeId) {
      case 'planner':
        return 'segv_planner';
      case 'motor':
        return 'rogue_motor';
      case 'brake':
        return 'rogue_brake';
      case 'infotainment':
        return 'cpu_flood';
      default:
        return 'kill_lidar';
    }
  };

  return (
    <section
      className={`trace-workbench layout-${layout}`}
      role="region"
      aria-label="QNX 8.0 Kernel Trace Debugger"
    >
      {/* Draggable Horizontal Cockpit Splitter */}
      {layout === 'split' && (
        <div
          className="wb-splitter-handle"
          onPointerDown={(e) => {
            e.preventDefault();
            onStartSplitterDrag?.(e.clientY);
          }}
          role="separator"
          aria-orientation="horizontal"
          aria-label="Resize 3D viewport and Packet Inspector pane"
          title="Drag vertically to resize 3D Viewport / Kernel Debugger"
        >
          <span className="wb-splitter-grip" />
        </div>
      )}

      {/* Workbench Tab & Export Header */}
      <div className="trace-wb-head">
        <div className="trace-wb-title-group">
          <Terminal size={14} className="accent-teal-icon" />
          <strong>QNX 8.0 Kernel Trace</strong>
          <span className="ws-head-badge mono">
            {packets.length.toLocaleString()} frames · {alertCount.toLocaleString()} alerts
          </span>
          {frame && (
            <span className="ws-head-tick mono">
              T{frame.tick} · {traceSourceLabel}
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
            <Binary size={12} />
            <span>Packet Dissector</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'flow'}
            className={`wb-tab ${view === 'flow' ? 'active' : ''}`}
            onClick={() => onViewChange('flow')}
          >
            <GitBranch size={12} />
            <span>IPC Flow Graph</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'sched'}
            className={`wb-tab ${view === 'sched' ? 'active' : ''}`}
            onClick={() => onViewChange('sched')}
          >
            <Activity size={12} />
            <span>Scheduler &amp; EV Curves</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'copilot'}
            className={`wb-tab ${view === 'copilot' ? 'active' : ''}`}
            onClick={() => onViewChange('copilot')}
          >
            <Sparkles size={12} />
            <span>AI Forensics</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'policy'}
            className={`wb-tab ${view === 'policy' ? 'active' : ''}`}
            onClick={() => onViewChange('policy')}
            title="Interactive .secpol / C11 What-If Policy Sandbox"
          >
            <FlaskConical size={12} />
            <span>Policy Sandbox</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={view === 'proof'}
            className={`wb-tab ${view === 'proof' ? 'active' : ''}`}
            onClick={() => onViewChange('proof')}
          >
            <ShieldCheck size={12} />
            <span>Target &amp; Proof</span>
          </button>
        </nav>

        <div className="trace-wb-actions">
          <button
            type="button"
            className="pill-btn subtle"
            onClick={() => onExportTrace('pcapng')}
            title="Export standard LINKTYPE_USER0 .pcapng capture (compatible with Wireshark®)"
          >
            <Download size={12} />
            <span className="wb-act-lbl">.pcapng</span>
          </button>

          <button
            type="button"
            className="pill-btn subtle"
            onClick={() => onExportTrace('lua')}
            title="Download PCAPNG Lua dissector plugin (tools/wireshark/qnx_ipc.lua)"
          >
            <FileCode2 size={12} />
            <span className="wb-act-lbl">qnx_ipc.lua</span>
          </button>

          <button
            type="button"
            className="pill-btn subtle"
            onClick={() => onExportTrace('csv')}
            title="Export dissected packets to CSV"
          >
            <FileSpreadsheet size={12} />
            <span className="wb-act-lbl">CSV</span>
          </button>

          <button
            type="button"
            className="pill-btn subtle"
            onClick={() => onLayoutChange(layout === 'split' ? 'full' : 'split')}
            title={layout === 'split' ? 'Expand debugger to 100vh' : 'Restore split 3D + Debugger cockpit'}
          >
            {layout === 'split' ? <Maximize2 size={12} /> : <Minimize2 size={12} />}
            <span>{layout === 'split' ? 'Full' : 'Split 3D'}</span>
          </button>
        </div>
      </div>

      {/* Unified Command Deck: qnx> CLI + fault palette + storm tray + trace source in ONE compact strip */}
      <div className="ws-command-deck" role="group" aria-label="Debugger command deck">
      <DebuggerCliBar onExecuteCommand={onInjectCommand} onFilterApply={onFilterChange} />
      <FaultInjectorBar
        stagedFaults={stagedFaults}
        activeScenario={scenario}
        draggingFault={draggingFault}
        traceSource={traceSource}
        traceLoading={traceLoading}
        packetCount={packets.length}
        onDraggingFaultChange={onDraggingFaultChange}
        onAddStagedFault={onAddStagedFault}
        onRemoveStagedFault={onRemoveStagedFault}
        onClearStage={onClearStage}
        onTriggerSingle={(f) => {
          void onTriggerFaults([f]);
        }}
        onIgniteStage={() => {
          if (stagedFaults.length > 0) {
            void onTriggerFaults(stagedFaults, `Staged Chaos Storm (${stagedFaults.length} faults)`);
          }
        }}
        onTriggerFullStorm={() => {
          void onTriggerFaults(
            ['kill_lidar', 'segv_planner', 'rogue_brake', 'rogue_motor', 'cpu_flood'],
            'Full Compound Chaos Storm',
          );
        }}
        onResetCruise={() => {
          void onInjectCommand({ action: 'reset', summary: 'Reset to clean EV cruising' });
        }}
        onSwitchTraceSource={(kind) => {
          void onSwitchTraceSource(kind);
        }}
      />
      </div>

      {/* Active Debugger View Body */}
      <div className="trace-wb-body">
        {view === 'packets' ? (
          <PacketDissectorView
            packets={packets}
            selectedPacketNo={selectedPacketNo}
            followPlayhead={followPlayhead}
            filterExpr={filterExpr}
            traceSource={traceSource}
            traceEpoch={traceEpoch}
            draggingFault={draggingFault}
            onSelectPacket={(pkt) => {
              onSelectPacket(pkt);
              onSeek(pkt.frameIndex);
            }}
            onFollowPlayheadChange={onFollowPlayheadChange}
            onFilterChange={onFilterChange}
            onInjectCommand={onInjectCommand}
            onDropFaultOnDebugger={(fault) => {
              void onTriggerFaults([fault], `Dropped ${fault} onto Packet Stream`);
            }}
          />
        ) : view === 'flow' ? (
          <IpcFlowGraphView
            packets={packets}
            selectedPacketNo={selectedPacketNo}
            currentTick={frame?.tick ?? 22}
            draggingFault={draggingFault}
            onSelectPacket={(pkt) => {
              onSelectPacket(pkt);
              onSeek(pkt.frameIndex);
            }}
            onOpenInDissector={(pkt) => {
              onSelectPacket(pkt);
              onSeek(pkt.frameIndex);
              if (filterExpr) onFilterChange('');
              if (brushedRange) onBrushTickRange?.(null);
              onViewChange('packets');
            }}
            onTriggerNodeFault={(nodeId, dropped) => {
              if (!dropped && nodeId === 'mono') {
                void onInjectCommand({
                  action: 'kill',
                  proc: 'mono',
                  signal: 9,
                  summary: 'IPC Flow Kill on aegis-mono',
                });
                return;
              }
              const f = mapNodeToFault(nodeId, dropped);
              void onTriggerFaults([f], `IPC Flow Injection on ${nodeId}: ${f}`);
            }}
          />
        ) : view === 'sched' ? (
          <SchedulerTimelineView
            frames={frames}
            frame={frame}
            currentIndex={currentIndex}
            brushedRange={brushedRange}
            onSeek={onSeek}
            onBrushTickRange={onBrushTickRange}
          />
        ) : view === 'policy' ? (
          <PolicySandboxView
            sessionMode={sessionMode}
            activeExperiment={policyExperimentLabel}
            onRunExperiment={onRunPolicyExperiment}
            onOpenDissector={(expr) => {
              onFilterChange(expr);
              onViewChange('packets');
            }}
          />
        ) : view === 'copilot' ? (
          <AiForensicsView
            packets={packets}
            scenario={scenario}
            traceSourceLabel={traceSourceLabel}
            traceEpoch={traceEpoch}
            onImportTraceFile={onImportTraceFile}
            onOpenPolicySandbox={() => onViewChange('policy')}
            onJumpToPacketNo={(packetNo) => {
              const found = packets.find((p) => p.no === packetNo);
              if (found) {
                onSelectPacket(found);
                onSeek(found.frameIndex);
                if (filterExpr) onFilterChange('');
                if (brushedRange) onBrushTickRange?.(null);
              }
              onViewChange('packets');
            }}
            onApplyFilter={(expr) => {
              onFilterChange(expr);
              onViewChange('packets');
            }}
          />
        ) : (
          <CryptographicProofView
            evidence={evidence}
            targetStatus={targetStatus}
            traceSourceLabel={traceSourceLabel}
            onConnectTarget={onConnectTarget}
            onPullLiveKev={onPullLiveKev}
            onImportTraceFile={onImportTraceFile}
            onExportTrace={onExportTrace}
          />
        )}
      </div>
    </section>
  );
}
