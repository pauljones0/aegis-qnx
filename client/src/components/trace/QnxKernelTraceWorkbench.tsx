import { lazy, memo, Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type UIEvent } from 'react';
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
import { defaultPolicyState, type PolicyEvaluation, type PolicyRuleId } from '../../../../shared/policySandbox';
import type {
  EvidenceData,
  FaultChipId,
  InjectedCommandSpec,
  ScenarioId,
  TargetConnectionMode,
  TargetConnectionStatus,
  TelemetryFrame,
} from '../../types';
import { DebuggerCliBar } from './DebuggerCliBar';
import { FaultInjectorBar } from './FaultInjectorBar';
import { PacketDissectorView } from './PacketDissectorView';

const IpcFlowGraphView = lazy(async () => ({ default: (await import('./IpcFlowGraphView')).IpcFlowGraphView }));
const SchedulerTimelineView = lazy(async () => ({ default: (await import('./SchedulerTimelineView')).SchedulerTimelineView }));
const AiForensicsView = lazy(async () => ({ default: (await import('./AiForensicsView')).AiForensicsView }));
const PolicySandboxView = lazy(async () => ({ default: (await import('./PolicySandboxView')).PolicySandboxView }));
const CryptographicProofView = lazy(async () => ({ default: (await import('./CryptographicProofView')).CryptographicProofView }));

const VIEW_ORDER: TraceViewId[] = ['packets', 'flow', 'sched', 'copilot', 'policy', 'proof'];
const VIEW_TABS = [
  { id: 'packets' as const, label: 'Packet Dissector', icon: Binary },
  { id: 'flow' as const, label: 'IPC Flow Graph', icon: GitBranch },
  { id: 'sched' as const, label: 'Scheduler & EV Curves', icon: Activity },
  { id: 'copilot' as const, label: 'AI Forensics', icon: Sparkles },
  { id: 'policy' as const, label: 'Policy Sandbox', icon: FlaskConical, title: 'Interactive .secpol / C11 What-If Policy Sandbox' },
  { id: 'proof' as const, label: 'Target & Proof', icon: ShieldCheck },
];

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
  stagePct?: number;
  onSetStagePct?: (pct: number) => void;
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
  onResetPolicyExperiment?: () => Promise<string>;
  onReturnVerifiedCapture?: () => void;
  policyExperimentLabel: string | null;
  sessionMode: 'live_qnx' | 'verified_replay' | 'interactive_sandbox';
}

export const QnxKernelTraceWorkbench = memo(function QnxKernelTraceWorkbench({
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
  stagePct = 42,
  onSetStagePct,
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
  onResetPolicyExperiment,
  onReturnVerifiedCapture,
  policyExperimentLabel,
  sessionMode,
}: QnxKernelTraceWorkbenchProps) {
  const alertCount = useMemo(
    () => packets.filter((p) => p.severity === 'crit' || p.severity === 'warn').length,
    [packets],
  );
  const [policyState, setPolicyState] = useState<Record<PolicyRuleId, boolean>>(() => defaultPolicyState());
  const [activatedViews, setActivatedViews] = useState<TraceViewId[]>(() =>
    Array.from(new Set<TraceViewId>(['packets', view])),
  );
  useEffect(() => {
    setActivatedViews((current) => current.includes(view) ? current : [...current, view]);
  }, [view]);

  const panelScrollsRef = useRef<Map<TraceViewId, Map<HTMLElement, number>>>(new Map());
  const activeViewRef = useRef(view);
  activeViewRef.current = view;

  const handlePanelScrollCapture = (tabId: TraceViewId, e: UIEvent<HTMLDivElement>) => {
    if (activeViewRef.current !== tabId) return;
    const target = e.target;
    if (!(target instanceof HTMLElement)) return;
    let map = panelScrollsRef.current.get(tabId);
    if (!map) {
      map = new Map();
      panelScrollsRef.current.set(tabId, map);
    }
    map.set(target, target.scrollTop);
  };

  useLayoutEffect(() => {
    if (view === 'packets') return;
    const saved = panelScrollsRef.current.get(view);
    if (!saved) return;
    for (const [el, top] of Array.from(saved.entries())) {
      if (!el.isConnected) {
        saved.delete(el);
        continue;
      }
      el.scrollTop = top;
    }
  }, [view]);

  const handleTabKeyDown = (event: React.KeyboardEvent<HTMLElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    const current = VIEW_ORDER.indexOf(view);
    const next = event.key === 'Home'
      ? 0
      : event.key === 'End'
        ? VIEW_ORDER.length - 1
        : (current + (event.key === 'ArrowRight' ? 1 : -1) + VIEW_ORDER.length) % VIEW_ORDER.length;
    const nextView = VIEW_ORDER[next];
    onViewChange(nextView);
    requestAnimationFrame(() => document.getElementById(`wb-tab-${nextView}`)?.focus());
  };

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
      id="trace-workbench-panel"
      tabIndex={-1}
      className={`trace-workbench layout-${layout}`}
      role="region"
      aria-label="QNX 8.0 Kernel Trace Debugger"
    >
      {/* Draggable Horizontal Cockpit Splitter */}
      {layout === 'split' && (
        <div
          className="wb-splitter-handle"
          tabIndex={0}
          onPointerDown={(e) => {
            e.preventDefault();
            onStartSplitterDrag?.(e.clientY);
          }}
          onKeyDown={(e) => {
            if (!onSetStagePct) return;
            if (e.key === 'ArrowUp') {
              e.preventDefault();
              onSetStagePct(Math.max(28, stagePct - 4));
            } else if (e.key === 'ArrowDown') {
              e.preventDefault();
              onSetStagePct(Math.min(72, stagePct + 4));
            } else if (e.key === 'Home') {
              e.preventDefault();
              onSetStagePct(28);
            } else if (e.key === 'End') {
              e.preventDefault();
              onSetStagePct(72);
            }
          }}
          role="separator"
          aria-orientation="horizontal"
          aria-valuenow={stagePct}
          aria-valuemin={28}
          aria-valuemax={72}
          aria-label="Resize 3D viewport and Packet Inspector pane"
          title="Drag vertically or press ArrowUp/ArrowDown to resize 3D Viewport / Kernel Debugger"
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

        <div className="trace-wb-tabs" role="tablist" aria-label="Debugger views" onKeyDown={handleTabKeyDown}>
          {VIEW_TABS.map((tab) => {
            const Icon = tab.icon;
            const selected = view === tab.id;
            const mounted = activatedViews.includes(tab.id);
            return (
              <button
                key={tab.id}
                id={`wb-tab-${tab.id}`}
                type="button"
                role="tab"
                aria-selected={selected}
                aria-controls={mounted ? `wb-panel-${tab.id}` : undefined}
                tabIndex={selected ? 0 : -1}
                className={`wb-tab ${selected ? 'active' : ''}`}
                onClick={() => onViewChange(tab.id)}
                title={'title' in tab ? tab.title : tab.label}
              >
                <Icon size={12} />
                <span>{tab.label}</span>
              </button>
            );
          })}
        </div>

        <div className="trace-wb-actions">
          <button
            type="button"
            className="pill-btn subtle"
            aria-label="Export PCAPNG"
            disabled={packets.length === 0}
            onClick={() => onExportTrace('pcapng')}
            title="Export standard LINKTYPE_USER0 .pcapng capture (compatible with Wireshark®)"
          >
            <Download size={12} />
            <span className="wb-act-lbl">.pcapng</span>
          </button>

          <button
            type="button"
            className="pill-btn subtle"
            aria-label="Download Wireshark Lua dissector"
            onClick={() => onExportTrace('lua')}
            title="Download PCAPNG Lua dissector plugin (tools/wireshark/qnx_ipc.lua)"
          >
            <FileCode2 size={12} />
            <span className="wb-act-lbl">qnx_ipc.lua</span>
          </button>

          <button
            type="button"
            className="pill-btn subtle"
            aria-label="Export CSV"
            disabled={packets.length === 0}
            onClick={() => onExportTrace('csv')}
            title="Export dissected packets to CSV"
          >
            <FileSpreadsheet size={12} />
            <span className="wb-act-lbl">CSV</span>
          </button>

          <button
            type="button"
            className="pill-btn subtle"
            aria-label={layout === 'split' ? 'Expand debugger to full screen' : 'Restore split 3D and debugger view'}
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

      <div className="trace-wb-body" aria-busy={traceLoading}>
        {traceLoading && (
          <div className="ws-loading-bar" role="status" aria-label="Parsing kernel trace">
            <span />
          </div>
        )}
        {activatedViews.includes('packets') && (
          <div id="wb-panel-packets" className="trace-view-panel" role="tabpanel" aria-labelledby="wb-tab-packets" hidden={view !== 'packets'}>
            <PacketDissectorView
              packets={packets}
              selectedPacketNo={selectedPacketNo}
              followPlayhead={followPlayhead}
              filterExpr={filterExpr}
              traceSource={traceSource}
              traceEpoch={traceEpoch}
              isActiveView={view === 'packets'}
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
          </div>
        )}
        {activatedViews.includes('flow') && (
          <div id="wb-panel-flow" className="trace-view-panel" role="tabpanel" aria-labelledby="wb-tab-flow" hidden={view !== 'flow'} onScrollCapture={(e) => handlePanelScrollCapture('flow', e)}>
            <Suspense fallback={<div className="ws-view-loading" role="status">Loading IPC Flow Graph…</div>}>
              <IpcFlowGraphView
                packets={packets}
                selectedPacketNo={selectedPacketNo}
                currentTick={frame?.tick ?? 22}
                isActiveView={view === 'flow'}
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
                    void onInjectCommand({ action: 'kill', proc: 'mono', signal: 9, summary: 'IPC Flow Kill on aegis-mono' });
                    return;
                  }
                  const f = mapNodeToFault(nodeId, dropped);
                  void onTriggerFaults([f], `IPC Flow Injection on ${nodeId}: ${f}`);
                }}
              />
            </Suspense>
          </div>
        )}
        {activatedViews.includes('sched') && (
          <div id="wb-panel-sched" className="trace-view-panel" role="tabpanel" aria-labelledby="wb-tab-sched" hidden={view !== 'sched'} onScrollCapture={(e) => handlePanelScrollCapture('sched', e)}>
            <Suspense fallback={<div className="ws-view-loading" role="status">Loading Scheduler &amp; EV Curves…</div>}>
              <SchedulerTimelineView
                frames={frames}
                frame={frame}
                currentIndex={currentIndex}
                isActiveView={view === 'sched'}
                brushedRange={brushedRange}
                onSeek={onSeek}
                onBrushTickRange={onBrushTickRange}
              />
            </Suspense>
          </div>
        )}
        {activatedViews.includes('policy') && (
          <div id="wb-panel-policy" className="trace-view-panel" role="tabpanel" aria-labelledby="wb-tab-policy" hidden={view !== 'policy'} onScrollCapture={(e) => handlePanelScrollCapture('policy', e)}>
            <Suspense fallback={<div className="ws-view-loading" role="status">Loading Policy Sandbox…</div>}>
              <PolicySandboxView
                sessionMode={sessionMode}
                activeExperiment={policyExperimentLabel}
                policyState={policyState}
                onPolicyStateChange={setPolicyState}
                onRunExperiment={onRunPolicyExperiment}
                onResetExperiment={onResetPolicyExperiment}
                onOpenDissector={(expr) => {
                  onFilterChange(expr);
                  onViewChange('packets');
                }}
              />
            </Suspense>
          </div>
        )}
        {activatedViews.includes('copilot') && (
          <div id="wb-panel-copilot" className="trace-view-panel" role="tabpanel" aria-labelledby="wb-tab-copilot" hidden={view !== 'copilot'} onScrollCapture={(e) => handlePanelScrollCapture('copilot', e)}>
            <Suspense fallback={<div className="ws-view-loading" role="status">Loading AI Forensics…</div>}>
              <AiForensicsView
                packets={packets}
                scenario={scenario}
                traceSourceLabel={traceSourceLabel}
                traceEpoch={traceEpoch}
                isActiveView={view === 'copilot'}
                onImportTraceFile={onImportTraceFile}
                onOpenPolicySandbox={() => onViewChange('policy')}
                onReturnVerifiedCapture={onReturnVerifiedCapture}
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
            </Suspense>
          </div>
        )}
        {activatedViews.includes('proof') && (
          <div id="wb-panel-proof" className="trace-view-panel" role="tabpanel" aria-labelledby="wb-tab-proof" hidden={view !== 'proof'} onScrollCapture={(e) => handlePanelScrollCapture('proof', e)}>
            <Suspense fallback={<div className="ws-view-loading" role="status">Loading Target &amp; Proof…</div>}>
              <CryptographicProofView
                evidence={evidence}
                targetStatus={targetStatus}
                traceSourceLabel={traceSourceLabel}
                onConnectTarget={onConnectTarget}
                onPullLiveKev={onPullLiveKev}
                onImportTraceFile={onImportTraceFile}
                onExportTrace={onExportTrace}
              />
            </Suspense>
          </div>
        )}
      </div>
    </section>
  );
});
