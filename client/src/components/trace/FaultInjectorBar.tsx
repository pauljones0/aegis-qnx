import { useEffect, useRef, useState } from 'react';
import { ChevronDown, Flame, GripVertical, Plus, RotateCcw, Zap } from 'lucide-react';
import { FAULT_CHIPS } from '../../data/scenarios';
import type { FaultChipId, ScenarioId } from '../../types';

const PRIMARY_INLINE_FAULTS = new Set<FaultChipId>(['kill_lidar', 'rogue_motor']);

interface FaultInjectorBarProps {
  stagedFaults: FaultChipId[];
  activeScenario: ScenarioId;
  draggingFault: FaultChipId | null;
  traceSource: 'fused' | 'live_ipc' | 'raw_kev' | 'uploaded_trace';
  traceLoading: boolean;
  packetCount: number;
  onDraggingFaultChange: (fault: FaultChipId | null) => void;
  onAddStagedFault: (fault: FaultChipId) => void;
  onRemoveStagedFault: (fault: FaultChipId) => void;
  onClearStage: () => void;
  onTriggerSingle: (fault: FaultChipId) => void;
  onIgniteStage: () => void;
  onTriggerFullStorm: () => void;
  onResetCruise: () => void;
  onSwitchTraceSource: (kind: 'fused' | 'live_ipc' | 'raw_kev') => void;
}

const CHIP_SHORT_LABELS: Partial<Record<FaultChipId, string>> = {
  kill_lidar: 'SIGKILL LiDAR',
  segv_planner: 'SIGSEGV Plan',
  rogue_motor: 'Motor +350Nm',
  rogue_brake: 'Brake 0%',
  cpu_flood: 'CPU P10',
  cutin_hazard: 'Cut-In 38m',
};

const CHIP_TINY_LABELS: Partial<Record<FaultChipId, string>> = {
  kill_lidar: 'LiDAR',
  segv_planner: 'Planner',
  rogue_motor: '+350Nm',
  rogue_brake: 'Brk 0%',
  cpu_flood: 'CPU',
  cutin_hazard: 'Cut-In',
};

export function FaultInjectorBar({
  stagedFaults,
  activeScenario,
  draggingFault,
  traceSource,
  traceLoading,
  packetCount,
  onDraggingFaultChange,
  onAddStagedFault,
  onRemoveStagedFault,
  onClearStage,
  onTriggerSingle,
  onIgniteStage,
  onTriggerFullStorm,
  onResetCruise,
  onSwitchTraceSource,
}: FaultInjectorBarProps) {
  const [trayHover, setTrayHover] = useState(false);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const overflowRef = useRef<HTMLDivElement | null>(null);
  const overflowBtnRef = useRef<HTMLButtonElement | null>(null);

  useEffect(() => {
    if (!overflowOpen) return;
    window.requestAnimationFrame(() => {
      overflowRef.current?.querySelector<HTMLButtonElement>('.ws-fault-overflow-menu .ws-fault-chip-btn')?.focus();
    });
    const onDown = (ev: MouseEvent) => {
      if (overflowRef.current && !overflowRef.current.contains(ev.target as Node)) {
        setOverflowOpen(false);
      }
    };
    const onEsc = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') {
        ev.preventDefault();
        ev.stopPropagation();
        setOverflowOpen(false);
        overflowBtnRef.current?.focus();
      }
    };
    window.addEventListener('mousedown', onDown);
    window.addEventListener('keydown', onEsc, true);
    return () => {
      window.removeEventListener('mousedown', onDown);
      window.removeEventListener('keydown', onEsc, true);
    };
  }, [overflowOpen]);

  const menuChips = FAULT_CHIPS.filter(
    (c) => !PRIMARY_INLINE_FAULTS.has(c.id) || (stagedFaults.length > 0 && stagedFaults.includes(c.id)),
  );

  return (
    <div className="ws-injector-bar" role="toolbar" aria-label="Debugger fault injection palette">
      <div className="ws-injector-chips">
        <span className="ws-injector-label mono">INJECT</span>
        {FAULT_CHIPS.map((chip) => {
          const isStaged = stagedFaults.includes(chip.id);
          const isSecondary = !PRIMARY_INLINE_FAULTS.has(chip.id);
          const isActive =
            (activeScenario === 'kill_lidar' && chip.id === 'kill_lidar') ||
            (activeScenario === 'segv_planner' && chip.id === 'segv_planner') ||
            (activeScenario === 'cpu_flood' && chip.id === 'cpu_flood') ||
            (activeScenario === 'rogue_brake' && chip.id === 'rogue_brake') ||
            (activeScenario === 'rogue_motor' && chip.id === 'rogue_motor');
          const displayLabel = CHIP_SHORT_LABELS[chip.id] ?? chip.label;
          return (
            <div
              key={chip.id}
              className={`ws-fault-chip-wrap tone-${chip.tone} ${isSecondary ? 'ws-fault-secondary' : ''} ${isActive ? 'active' : ''} ${draggingFault === chip.id ? 'dragging' : ''}`}
              draggable
              onDragStart={(e) => {
                e.dataTransfer.setData('text/aegis-fault', chip.id);
                e.dataTransfer.effectAllowed = 'copy';
                onDraggingFaultChange(chip.id);
              }}
              onDragEnd={() => onDraggingFaultChange(null)}
              title={`${chip.description} — Click to inject now, drag onto 3D vehicle/table/tray`}
            >
              <button
                type="button"
                className="ws-fault-chip-btn"
                data-fault-id={chip.id}
                onClick={() => onTriggerSingle(chip.id)}
              >
                <GripVertical size={10} className="ws-grip" />
                <span className="chip-lbl-long">{displayLabel}</span>
                <span className="chip-lbl-short">{CHIP_TINY_LABELS[chip.id] ?? displayLabel}</span>
              </button>
              <button
                type="button"
                className={`ws-fault-stage-btn ${isStaged ? 'staged' : ''}`}
                onClick={() => (isStaged ? onRemoveStagedFault(chip.id) : onAddStagedFault(chip.id))}
                title={isStaged ? 'Remove from Chaos Storm tray' : 'Add to Chaos Storm tray'}
                aria-label={`${isStaged ? 'Remove' : 'Stage'} ${chip.label}`}
              >
                {isStaged ? '✓' : <Plus size={10} />}
              </button>
            </div>
          );
        })}

        {/* Compact overflow menu at narrower viewports (<= 1480px) so qnx> CLI keeps >=240px */}
        <div className="ws-fault-overflow" ref={overflowRef}>
          <button
            ref={overflowBtnRef}
            type="button"
            className={`ws-action-btn ws-overflow-btn ${overflowOpen || stagedFaults.length > 0 ? 'active' : ''}`}
            onClick={() => setOverflowOpen((v) => !v)}
            aria-expanded={overflowOpen}
            aria-haspopup="dialog"
            aria-controls={overflowOpen ? 'ws-fault-overflow-popover' : undefined}
            aria-label="More fault actions and storm staging"
            title="More faults & Chaos Storm staging tray"
          >
            <span>{stagedFaults.length > 0 ? `Faults (${stagedFaults.length})` : '+4 Faults'}</span>
            <ChevronDown size={11} />
          </button>
          {overflowOpen && (
            <div
              id="ws-fault-overflow-popover"
              className="ws-fault-overflow-menu"
              role="dialog"
              aria-modal="false"
              aria-label="Fault injection and storm staging"
              onKeyDown={(e) => {
                if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
                const items = Array.from(
                  e.currentTarget.querySelectorAll<HTMLButtonElement>('.ws-fault-chip-btn'),
                );
                if (items.length === 0) return;
                e.preventDefault();
                e.stopPropagation();
                const cur = items.indexOf(document.activeElement as HTMLButtonElement);
                const next =
                  e.key === 'Home'
                    ? 0
                    : e.key === 'End'
                      ? items.length - 1
                      : e.key === 'ArrowDown'
                        ? (cur < 0 ? 0 : (cur + 1) % items.length)
                        : (cur <= 0 ? items.length - 1 : cur - 1);
                items[next]?.focus();
              }}
            >
              <div className="ws-overflow-head mono">Fault Injection &amp; Storm Staging</div>
              <div className="ws-overflow-list">
                {menuChips.map((chip) => {
                  const isStaged = stagedFaults.includes(chip.id);
                  return (
                    <div key={chip.id} className={`ws-fault-chip-wrap tone-${chip.tone}`}>
                      <button
                        type="button"
                        className="ws-fault-chip-btn"
                        onClick={() => {
                          setOverflowOpen(false);
                          onTriggerSingle(chip.id);
                        }}
                      >
                        <span>{CHIP_SHORT_LABELS[chip.id] ?? chip.label}</span>
                      </button>
                      <button
                        type="button"
                        className={`ws-fault-stage-btn ${isStaged ? 'staged' : ''}`}
                        onClick={() => (isStaged ? onRemoveStagedFault(chip.id) : onAddStagedFault(chip.id))}
                        aria-label={`${isStaged ? 'Remove' : 'Stage'} ${chip.label}`}
                      >
                        {isStaged ? '✓' : <Plus size={10} />}
                      </button>
                    </div>
                  );
                })}
              </div>
              {stagedFaults.length > 0 && (
                <div className="ws-overflow-stage-row">
                  <button
                    type="button"
                    className="ws-tray-ignite"
                    onClick={() => {
                      setOverflowOpen(false);
                      onIgniteStage();
                    }}
                  >
                    <Zap size={11} />
                    <span>Ignite Staged ({stagedFaults.length})</span>
                  </button>
                  <button type="button" className="ws-tray-clear mono" onClick={onClearStage}>
                    Clear
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Storm Staging Tray + Action Controls */}
      <div className="ws-injector-actions">
        <div
          className={`ws-storm-tray ws-fault-secondary ${trayHover ? 'hover' : ''} ${stagedFaults.length > 0 ? 'armed' : ''}`}
          onDragOver={(e) => {
            e.preventDefault();
            e.dataTransfer.dropEffect = 'copy';
            if (!trayHover) setTrayHover(true);
          }}
          onDragLeave={(e) => {
            if (!e.currentTarget.contains(e.relatedTarget as Node)) {
              setTrayHover(false);
            }
          }}
          onDrop={(e) => {
            e.preventDefault();
            setTrayHover(false);
            const id = (e.dataTransfer.getData('text/aegis-fault') as FaultChipId) || draggingFault;
            if (id) onAddStagedFault(id);
            onDraggingFaultChange(null);
          }}
          aria-label="Chaos Storm staging tray"
        >
          {stagedFaults.length === 0 ? (
            <span className="ws-tray-empty mono">Stage Storm</span>
          ) : (
            <div className="ws-tray-pills">
              {stagedFaults.map((fid) => {
                const spec = FAULT_CHIPS.find((c) => c.id === fid);
                return (
                  <button
                    key={fid}
                    type="button"
                    className="ws-tray-badge mono"
                    onClick={() => onRemoveStagedFault(fid)}
                    title="Click to unstage"
                  >
                    {spec?.shortTag ?? fid} ×
                  </button>
                );
              })}
              <button
                type="button"
                className="ws-tray-ignite"
                onClick={onIgniteStage}
                title="Execute all staged faults simultaneously"
              >
                <Zap size={11} />
                <span>Ignite ({stagedFaults.length})</span>
              </button>
              <button type="button" className="ws-tray-clear mono" onClick={onClearStage} title="Clear tray">
                Clear
              </button>
            </div>
          )}
        </div>

        <button
          type="button"
          className={`ws-action-btn storm ${activeScenario === 'chaos_storm' ? 'active' : ''}`}
          data-fault-id="chaos_storm"
          onClick={onTriggerFullStorm}
          title="Simultaneous SIGKILL LiDAR + SIGSEGV Planner + Rogue Brake + Rogue Motor + CPU Flood"
        >
          <Flame size={11} />
          <span>Storm</span>
        </button>

        <button
          type="button"
          className="ws-action-btn reset"
          onClick={onResetCruise}
          title="Resume continuous clean autonomous EV highway cruising"
        >
          <RotateCcw size={11} />
          <span>Reset</span>
        </button>

        <div className="ws-source-switch" role="group" aria-label="Kernel trace source">
          <button
            type="button"
            aria-pressed={traceSource === 'fused'}
            disabled={traceLoading}
            className={`ws-src-btn ${traceSource === 'fused' ? 'active' : ''}`}
            onClick={() => onSwitchTraceSource('fused')}
            title="Interleave real QNX C11 wire taps with correlated .kev kernel events"
          >
            Fused
          </button>
          <button
            type="button"
            aria-pressed={traceSource === 'live_ipc'}
            disabled={traceLoading}
            className={`ws-src-btn ${traceSource === 'live_ipc' ? 'active' : ''}`}
            onClick={() => onSwitchTraceSource('live_ipc')}
            title="C11 resource manager wire payloads only"
          >
            C11 Wire
          </button>
          <button
            type="button"
            aria-pressed={traceSource === 'raw_kev'}
            disabled={traceLoading}
            className={`ws-src-btn ${traceSource === 'raw_kev' ? 'active' : ''}`}
            onClick={() => onSwitchTraceSource('raw_kev')}
            title="Load full 50k+ event raw QNX tracelogger .kev binary capture"
          >
            {traceLoading ? '.kev…' : 'Raw .kev'}
          </button>
          {traceSource === 'uploaded_trace' && (
            <span className="ws-src-tag t-kev mono" title="External trace loaded">UPLOADED</span>
          )}
          <span className="ws-pkt-badge mono" title="Loaded trace events/packets">
            {packetCount.toLocaleString()} pkts
          </span>
        </div>
      </div>
    </div>
  );
}
