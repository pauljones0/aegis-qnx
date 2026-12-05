import { useEffect, useMemo, useRef, useState } from 'react';
import {
  ChevronDown,
  ChevronRight,
  Crosshair,
  Search,
  X,
} from 'lucide-react';
import type { QnxTracePacket, StructFieldSlice } from '../../data/qnxDissector';
import { compileDisplayFilter, QUICK_FILTERS } from '../../data/qnxFilter';

interface PacketDissectorViewProps {
  packets: QnxTracePacket[];
  selectedPacketNo: number | null;
  followPlayhead: boolean;
  filterExpr: string;
  onSelectPacket: (pkt: QnxTracePacket) => void;
  onFollowPlayheadChange: (follow: boolean) => void;
  onFilterChange: (expr: string) => void;
}

function toHexByte(b: number): string {
  return b.toString(16).padStart(2, '0');
}

function toAsciiChar(b: number): string {
  return b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.';
}

export function PacketDissectorView({
  packets,
  selectedPacketNo,
  followPlayhead,
  filterExpr,
  onSelectPacket,
  onFollowPlayheadChange,
  onFilterChange,
}: PacketDissectorViewProps) {
  const compiled = useMemo(() => compileDisplayFilter(filterExpr), [filterExpr]);
  const filteredPackets = useMemo(
    () => (compiled.valid ? packets.filter(compiled.predicate) : packets),
    [packets, compiled],
  );

  const selectedPacket = useMemo(() => {
    if (selectedPacketNo !== null) {
      const exact = filteredPackets.find((p) => p.no === selectedPacketNo) ?? packets.find((p) => p.no === selectedPacketNo);
      if (exact) return exact;
    }
    return filteredPackets[0] ?? packets[0] ?? null;
  }, [filteredPackets, packets, selectedPacketNo]);

  const [expandedLayers, setExpandedLayers] = useState<Record<string, boolean>>({});
  const [activeSlice, setActiveSlice] = useState<{ offset: number; length: number; name: string } | null>(null);
  const selectedRowRef = useRef<HTMLTableRowElement | null>(null);

  useEffect(() => {
    if (!selectedPacket) {
      setActiveSlice(null);
      return;
    }
    const initLayers: Record<string, boolean> = {};
    for (const layer of selectedPacket.layers) {
      initLayers[layer.id] = layer.defaultOpen ?? true;
    }
    setExpandedLayers(initLayers);
    setActiveSlice(selectedPacket.defaultSlice ?? null);
  }, [selectedPacket?.no]);

  useEffect(() => {
    if (selectedRowRef.current) {
      selectedRowRef.current.scrollIntoView({ block: 'nearest' });
    }
  }, [selectedPacket?.no]);

  const handleTableKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (filteredPackets.length === 0) return;
    const curIdx = selectedPacket ? filteredPackets.findIndex((p) => p.no === selectedPacket.no) : 0;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      const next = filteredPackets[Math.min(filteredPackets.length - 1, Math.max(0, curIdx) + 1)];
      if (next) onSelectPacket(next);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      const prev = filteredPackets[Math.max(0, (curIdx >= 0 ? curIdx : 0) - 1)];
      if (prev) onSelectPacket(prev);
    }
  };

  const toggleLayer = (id: string) => {
    setExpandedLayers((prev) => ({ ...prev, [id]: !prev[id] }));
  };

  const handleSelectField = (field: StructFieldSlice) => {
    if (field.length > 0) {
      setActiveSlice({ offset: field.offset, length: field.length, name: field.name });
    }
  };

  // Build 16-byte rows for Hex + ASCII inspector
  const hexRows = useMemo(() => {
    if (!selectedPacket) return [];
    const bytes = selectedPacket.rawBytes;
    const rows: Array<{ base: number; rowBytes: number[] }> = [];
    for (let off = 0; off < bytes.length; off += 16) {
      rows.push({
        base: off,
        rowBytes: Array.from(bytes.slice(off, off + 16)),
      });
    }
    return rows;
  }, [selectedPacket]);

  const isHighlightedByte = (idx: number): boolean => {
    if (!activeSlice || activeSlice.length <= 0) return false;
    return idx >= activeSlice.offset && idx < activeSlice.offset + activeSlice.length;
  };

  return (
    <div className="ws-dissector-shell">
      {/* Top Display Filter Toolbar */}
      <div className="ws-filter-bar">
        <div className={`ws-filter-input-wrap ${compiled.valid ? (filterExpr ? 'applied' : '') : 'invalid'}`}>
          <Search size={13} className="ws-filter-icon" />
          <input
            type="text"
            className="ws-filter-input mono"
            value={filterExpr}
            onChange={(e) => onFilterChange(e.target.value)}
            placeholder="Apply display filter… e.g. err == EPERM || proto == PULSE || (uid == 200 && tick >= 20)"
            aria-label="Wireshark QNX display filter"
            spellCheck={false}
          />
          {filterExpr && (
            <button
              type="button"
              className="ws-filter-clear"
              onClick={() => onFilterChange('')}
              aria-label="Clear filter"
            >
              <X size={12} />
            </button>
          )}
          <span className={`ws-filter-status mono ${compiled.valid ? 'ok' : 'err'}`}>
            {compiled.valid ? (filterExpr ? 'Active' : 'Ready') : compiled.error || 'Syntax error'}
          </span>
        </div>

        <button
          type="button"
          className={`pill-btn subtle ${followPlayhead ? 'active-pill' : ''}`}
          onClick={() => onFollowPlayheadChange(!followPlayhead)}
          title="Auto-select top kernel event when 3D simulation timeline moves"
        >
          <Crosshair size={12} />
          <span>Follow 3D Playhead</span>
        </button>

        <span className="ws-match-count mono">
          Showing {filteredPackets.length} / {packets.length} frames
        </span>
      </div>

      {/* Quick Filter Chips */}
      <div className="ws-quick-chips" role="toolbar" aria-label="Quick capture filters">
        {QUICK_FILTERS.map((qf) => {
          const active = filterExpr.trim() === qf.expr;
          return (
            <button
              key={qf.id}
              type="button"
              className={`ws-qchip ${qf.tone ?? 'neutral'} ${active ? 'active' : ''}`}
              onClick={() => onFilterChange(qf.expr)}
            >
              {qf.label}
            </button>
          );
        })}
      </div>

      {/* 3-Pane Wireshark Layout */}
      <div className="ws-3pane">
        {/* Pane 1: Packet List Table */}
        <div
          className="ws-packet-list-wrap"
          tabIndex={0}
          onKeyDown={handleTableKeyDown}
          aria-label="QNX kernel packet capture stream"
        >
          <table className="ws-packet-table">
            <thead>
              <tr>
                <th className="col-no">No.</th>
                <th className="col-tick">Tick</th>
                <th className="col-time">Time</th>
                <th className="col-src">Source</th>
                <th className="col-dst">Destination</th>
                <th className="col-proto">Proto</th>
                <th className="col-op">Op / Devctl</th>
                <th className="col-err">Status</th>
                <th className="col-len">Len</th>
                <th className="col-info">Info</th>
              </tr>
            </thead>
            <tbody>
              {filteredPackets.length === 0 ? (
                <tr>
                  <td colSpan={10} className="ws-empty-row">
                    No packets match filter <code>{filterExpr}</code>. Click <strong>All Frames</strong> to reset.
                  </td>
                </tr>
              ) : (
                filteredPackets.map((pkt) => {
                  const isSel = selectedPacket?.no === pkt.no;
                  return (
                    <tr
                      key={pkt.no}
                      ref={isSel ? selectedRowRef : null}
                      className={`ws-pkt-row sev-${pkt.severity} ${isSel ? 'selected' : ''}`}
                      onClick={() => onSelectPacket(pkt)}
                    >
                      <td className="mono col-no">{pkt.no}</td>
                      <td className="mono col-tick">T{pkt.tick}</td>
                      <td className="mono col-time">{pkt.tSec.toFixed(2)}s</td>
                      <td className="mono col-src" title={`${pkt.src} pid=${pkt.srcPid} uid=${pkt.srcUid} prio=${pkt.srcPrio}`}>
                        <span className="src-bin">{pkt.src}</span>
                        <span className="src-creds">·p{pkt.srcPrio}·u{pkt.srcUid}</span>
                      </td>
                      <td className="mono col-dst" title={pkt.dst}>{pkt.dst}</td>
                      <td className="col-proto">
                        <span className={`ws-proto-badge p-${pkt.proto.toLowerCase()}`}>{pkt.proto}</span>
                      </td>
                      <td className="mono col-op" title={pkt.op}>{pkt.op}</td>
                      <td className={`mono col-err ${pkt.errCode === 'EPERM' || pkt.errCode === 'SIGKILL' || pkt.errCode === 'SIGSEGV' || pkt.errCode === 'COLLISION' || pkt.errCode === 'STALLED' ? 'err-text' : pkt.severity === 'allow' ? 'ok-text' : ''}`}>
                        {pkt.errCode}
                      </td>
                      <td className="mono col-len">{pkt.len}B</td>
                      <td className="col-info" title={pkt.info}>{pkt.info}</td>
                    </tr>
                  );
                })
              )}
            </tbody>
          </table>
        </div>

        {/* Pane 2 & 3: Protocol Tree (Left) + Hex/ASCII Payload (Right) */}
        <div className="ws-bottom-split">
          {/* Pane 2: Collapsible Protocol & Struct Dissection Tree */}
          <div className="ws-proto-tree" aria-label="Protocol dissection tree">
            <div className="ws-subpane-head">
              <span>Packet Details · Dissection Tree</span>
              {selectedPacket && (
                <span className="mono muted-caption">
                  Frame #{selectedPacket.no} · T{selectedPacket.tick} · {selectedPacket.op}
                </span>
              )}
            </div>
            <div className="ws-proto-scroll">
              {!selectedPacket ? (
                <div className="ws-empty-subpane">Select a packet above to inspect QNX credentials and C11 fields.</div>
              ) : (
                selectedPacket.layers.map((layer) => {
                  const isOpen = expandedLayers[layer.id] !== false;
                  return (
                    <div key={layer.id} className="ws-layer-group">
                      <button
                        type="button"
                        className="ws-layer-toggle"
                        onClick={() => toggleLayer(layer.id)}
                        aria-expanded={isOpen}
                      >
                        {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                        <span className="ws-layer-title">{layer.title}</span>
                        {layer.badge && <span className="ws-layer-badge mono">{layer.badge}</span>}
                      </button>

                      {isOpen && (
                        <div className="ws-layer-fields">
                          {layer.fields.map((field, idx) => {
                            const hasBytes = field.length > 0;
                            const isActive =
                              hasBytes &&
                              activeSlice?.offset === field.offset &&
                              activeSlice?.length === field.length &&
                              activeSlice?.name === field.name;
                            return (
                              <div
                                key={`${field.name}-${idx}`}
                                className={`ws-field-row ${hasBytes ? 'clickable' : ''} ${isActive ? 'active' : ''}`}
                                onClick={() => handleSelectField(field)}
                                onMouseEnter={() => {
                                  if (hasBytes) handleSelectField(field);
                                }}
                              >
                                <span className="ws-field-name mono">{field.name}</span>
                                <span className="ws-field-type mono">{field.cType}</span>
                                <span className="ws-field-val mono">{field.value}</span>
                                {hasBytes && (
                                  <span className="ws-field-bytes mono">
                                    [0x{field.offset.toString(16).padStart(2, '0')} · {field.length}B]
                                  </span>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      )}
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Pane 3: Synchronized Hex + ASCII Inspector */}
          <div className="ws-hex-pane" aria-label="Hexadecimal byte inspector">
            <div className="ws-subpane-head">
              <span>{selectedPacket?.abiLabel ?? 'Packet Bytes'}</span>
              {activeSlice && (
                <span className="ws-slice-badge mono">
                  {activeSlice.name} [0x{activeSlice.offset.toString(16).padStart(2, '0')}..0x{(activeSlice.offset + activeSlice.length - 1).toString(16).padStart(2, '0')}]
                </span>
              )}
            </div>

            <div className="ws-hex-scroll mono">
              {!selectedPacket ? (
                <div className="ws-empty-subpane">No frame selected.</div>
              ) : (
                hexRows.map(({ base, rowBytes }) => (
                  <div key={base} className="ws-hex-row">
                    <span className="ws-hex-offset">{base.toString(16).padStart(4, '0')}</span>
                    <span className="ws-hex-bytes">
                      {Array.from({ length: 16 }).map((_, col) => {
                        const hasByte = col < rowBytes.length;
                        const absIdx = base + col;
                        const active = hasByte && isHighlightedByte(absIdx);
                        return (
                          <span
                            key={col}
                            className={`ws-byte ${col === 8 ? 'mid-gap' : ''} ${active ? `hl sev-${selectedPacket.severity}` : ''} ${!hasByte ? 'pad' : ''}`}
                          >
                            {hasByte ? toHexByte(rowBytes[col]) : '  '}
                          </span>
                        );
                      })}
                    </span>
                    <span className="ws-hex-ascii">
                      {rowBytes.map((b, col) => {
                        const absIdx = base + col;
                        const active = isHighlightedByte(absIdx);
                        return (
                          <span
                            key={col}
                            className={`ws-ascii-ch ${active ? `hl sev-${selectedPacket.severity}` : ''}`}
                          >
                            {toAsciiChar(b)}
                          </span>
                        );
                      })}
                    </span>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
