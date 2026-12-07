import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowDownUp,
  ChevronDown,
  ChevronRight,
  Copy,
  Crosshair,
  GitCompare,
  MessageSquare,
  Search,
  Send,
  Wrench,
  X,
} from 'lucide-react';
import {
  bytesToHexString,
  hexStringToBytes,
  serializeAegisCmd,
  serializeAegisMotorCmd,
  type QnxTracePacket,
  type StructFieldSlice,
} from '../../data/qnxDissector';
import {
  compileDisplayFilter,
  getFilterCompletions,
  QUICK_FILTERS,
  type FilterCompletionItem,
} from '../../data/qnxFilter';
import { copyTextSafe } from '../../utils/clipboard';
import type { FaultChipId, InjectedCommandSpec } from '../../types';

interface PacketDissectorViewProps {
  packets: QnxTracePacket[];
  selectedPacketNo: number | null;
  followPlayhead: boolean;
  filterExpr: string;
  traceSource?: string;
  traceEpoch?: number;
  draggingFault?: FaultChipId | null;
  onSelectPacket: (pkt: QnxTracePacket) => void;
  onFollowPlayheadChange: (follow: boolean) => void;
  onFilterChange: (expr: string) => void;
  onInjectCommand?: (spec: InjectedCommandSpec) => Promise<string>;
  onDropFaultOnDebugger?: (fault: FaultChipId) => void;
}

type SortColumn = 'no' | 'delta' | 'time' | 'src' | 'proto' | 'err';

const ROW_HEIGHT = 24;

function toHexByte(b: number): string {
  return b.toString(16).padStart(2, '0');
}

function toAsciiChar(b: number): string {
  return b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : '.';
}

function formatDeltaUs(deltaUs?: number): string {
  if (deltaUs === undefined || deltaUs < 0) return '--';
  if (deltaUs >= 1000) return `+${(deltaUs / 1000).toFixed(1)}ms`;
  return `+${Math.round(deltaUs)}µs`;
}

function cmpStr(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function isAuthorizedUidForTarget(target: 'motor' | 'brake', uid: number): boolean {
  if (uid === 0 || uid === 102) return true;
  if (target === 'motor' && uid === 103) return true;
  return false;
}

export function PacketDissectorView({
  packets,
  selectedPacketNo,
  followPlayhead,
  filterExpr,
  traceSource,
  traceEpoch = 0,
  draggingFault,
  onSelectPacket,
  onFollowPlayheadChange,
  onFilterChange,
  onInjectCommand,
  onDropFaultOnDebugger,
}: PacketDissectorViewProps) {
  const filterInputRef = useRef<HTMLInputElement | null>(null);
  const listWrapRef = useRef<HTMLDivElement | null>(null);
  const ctxMenuRef = useRef<HTMLDivElement | null>(null);

  const [sortCol, setSortCol] = useState<SortColumn | null>(null);
  const [sortAsc, setSortAsc] = useState(true);
  const [liveTail, setLiveTail] = useState(false);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(300);
  const [listDropHover, setListDropHover] = useState(false);

  const [expandedLayers, setExpandedLayers] = useState<Record<string, boolean>>({});
  const [activeSlice, setActiveSlice] = useState<{ offset: number; length: number; name: string } | null>(null);

  // Right-click context menu state + dynamic measured viewport clamp
  const [ctxMenu, setCtxMenu] = useState<{ x: number; y: number; pkt: QnxTracePacket } | null>(null);
  const [ctxPos, setCtxPos] = useState<{ left: number; top: number } | null>(null);

  // Display filter autocomplete state
  const [acOpen, setAcOpen] = useState(false);
  const [acIdx, setAcIdx] = useState(0);
  const [acUserNavigated, setAcUserNavigated] = useState(false);

  // Wireshark Packet Diff & Follow IPC Stream modals
  const [diffBasePkt, setDiffBasePkt] = useState<QnxTracePacket | null>(null);
  const [diffTargetPkt, setDiffTargetPkt] = useState<QnxTracePacket | null>(null);
  const [streamCenterPkt, setStreamCenterPkt] = useState<QnxTracePacket | null>(null);
  const [streamCopied, setStreamCopied] = useState(false);

  // Inline Packet Crafter state (full 40B struct fidelity)
  const [crafterOpen, setCrafterOpen] = useState(false);
  const [craftTarget, setCraftTarget] = useState<'motor' | 'brake'>('motor');
  const [craftUid, setCraftUid] = useState<number>(200);
  const [craftTick, setCraftTick] = useState<number>(22);
  const [craftSrcPid, setCraftSrcPid] = useState<number>(1036311);
  const [craftBrakePct, setCraftBrakePct] = useState<number>(0);
  const [craftTorqueNm, setCraftTorqueNm] = useState<number>(350);
  const [craftAebActive, setCraftAebActive] = useState<number>(0);
  const [craftHex, setCraftHex] = useState<string>('');
  const [craftStatus, setCraftStatus] = useState<string>('');
  const [craftError, setCraftError] = useState<string>('');

  const compiled = useMemo(() => compileDisplayFilter(filterExpr), [filterExpr]);
  const completions = useMemo(
    () => (acOpen ? getFilterCompletions(filterExpr, packets, 8) : []),
    [acOpen, filterExpr, packets],
  );
  useEffect(() => {
    setAcIdx(0);
    setAcUserNavigated(false);
  }, [filterExpr]);

  const applyCompletion = (item: FilterCompletionItem) => {
    const next = filterExpr.slice(0, item.replaceStart) + item.insertText + filterExpr.slice(item.replaceEnd);
    onFilterChange(next);
    setAcOpen(true);
    setAcUserNavigated(false);
    requestAnimationFrame(() => filterInputRef.current?.focus());
  };

  const streamPackets = useMemo(() => {
    if (!streamCenterPkt) return [];
    const epA = streamCenterPkt.src.toLowerCase().replace(/\s*\(.*?\)/g, '').trim();
    const epB = streamCenterPkt.dst.toLowerCase().replace(/\s*\(.*?\)/g, '').trim();
    if (!epA || !epB) return [streamCenterPkt];
    return packets.filter((p) => {
      const sa = p.src.toLowerCase();
      const sb = p.dst.toLowerCase();
      return (sa.includes(epA) && sb.includes(epB)) || (sa.includes(epB) && sb.includes(epA));
    });
  }, [streamCenterPkt, packets]);

  const diffRows = useMemo(() => {
    if (!diffBasePkt || !diffTargetPkt) return [];
    const aFields = new Map<string, string>();
    for (const l of diffBasePkt.layers) {
      for (const f of l.fields) aFields.set(`${l.id}:${f.name}`, f.value);
    }
    const bFields = new Map<string, string>();
    for (const l of diffTargetPkt.layers) {
      for (const f of l.fields) bFields.set(`${l.id}:${f.name}`, f.value);
    }
    const keys = Array.from(new Set([...aFields.keys(), ...bFields.keys()]));
    return keys.map((k) => {
      const va = aFields.get(k) ?? '—';
      const vb = bFields.get(k) ?? '—';
      return { key: k, a: va, b: vb, changed: va !== vb };
    });
  }, [diffBasePkt, diffTargetPkt]);
  const filteredPackets = useMemo(
    () => (compiled.valid ? packets.filter(compiled.predicate) : packets),
    [packets, compiled],
  );

  const sortedPackets = useMemo(() => {
    if (!sortCol) return filteredPackets;
    const copy = [...filteredPackets];
    const dir = sortAsc ? 1 : -1;
    copy.sort((a, b) => {
      switch (sortCol) {
        case 'no':
          return (a.no - b.no) * dir;
        case 'delta':
          return ((a.deltaUs ?? 0) - (b.deltaUs ?? 0)) * dir;
        case 'time':
          return ((a.tUs ?? a.tSec * 1_000_000) - (b.tUs ?? b.tSec * 1_000_000) || (a.no - b.no)) * dir;
        case 'src':
          return cmpStr(a.src, b.src) * dir;
        case 'proto':
          return cmpStr(a.proto, b.proto) * dir;
        case 'err':
          return cmpStr(a.errCode, b.errCode) * dir;
      }
    });
    return copy;
  }, [filteredPackets, sortCol, sortAsc]);

  const selectedIndex = useMemo(() => {
    if (sortedPackets.length === 0) return -1;
    if (selectedPacketNo !== null) {
      const idx = sortedPackets.findIndex((p) => p.no === selectedPacketNo);
      if (idx >= 0) return idx;
      if (packets.some((p) => p.no === selectedPacketNo)) return -1;
    }
    return 0;
  }, [sortedPackets, selectedPacketNo, packets]);

  const selectedPacket = useMemo(() => {
    if (selectedIndex >= 0 && sortedPackets[selectedIndex]) return sortedPackets[selectedIndex];
    if (selectedPacketNo !== null) {
      const exact = packets.find((p) => p.no === selectedPacketNo);
      if (exact) return exact;
    }
    return sortedPackets[0] ?? null;
  }, [sortedPackets, selectedIndex, packets, selectedPacketNo]);

  // Measure virtual scroll viewport container height
  useEffect(() => {
    const el = listWrapRef.current;
    if (!el) return;
    const updateH = () => {
      const h = el.clientHeight;
      if (h > 40) setViewportHeight(h);
    };
    updateH();
    const ro = new ResizeObserver(updateH);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // Reset scroll offset when filter/sort changes so filtered rows are never blank below fold
  useEffect(() => {
    setScrollTop(0);
    if (listWrapRef.current) {
      listWrapRef.current.scrollTop = 0;
    }
  }, [filterExpr, sortCol, sortAsc]);

  // Clamp scroll offset if switching to a smaller dataset shrinks total height below current viewport
  useEffect(() => {
    const maxScroll = Math.max(0, sortedPackets.length * ROW_HEIGHT - viewportHeight + 28);
    if (scrollTop > maxScroll) {
      setScrollTop(maxScroll);
      if (listWrapRef.current) listWrapRef.current.scrollTop = maxScroll;
    }
  }, [sortedPackets.length, viewportHeight, scrollTop]);

  // Keep selected packet scrolled into virtual viewport when moved by 3D playhead, arrows, filter clear, sort, or trace switch
  useEffect(() => {
    const el = listWrapRef.current;
    if (!el || selectedIndex < 0 || el.clientHeight <= 28) return;
    const rowTop = selectedIndex * ROW_HEIGHT;
    const headerH = 26;
    const viewTop = el.scrollTop;
    const viewBot = viewTop + el.clientHeight - headerH - ROW_HEIGHT;
    if (rowTop < viewTop) {
      el.scrollTop = rowTop;
      setScrollTop(el.scrollTop);
    } else if (rowTop > viewBot) {
      const target = Math.max(0, rowTop - el.clientHeight + headerH + ROW_HEIGHT * 2);
      el.scrollTop = target;
      setScrollTop(el.scrollTop);
    }
  }, [selectedIndex, filterExpr, sortCol, sortAsc, packets.length, viewportHeight]);

  // Live tail: scroll to bottom cleanly and keep virtualizer synced with DOM offset
  useEffect(() => {
    if (!liveTail || !listWrapRef.current) return;
    const el = listWrapRef.current;
    const target = Math.max(0, sortedPackets.length * ROW_HEIGHT - el.clientHeight + 28);
    el.scrollTop = target;
    setScrollTop(el.scrollTop);
  }, [liveTail, sortedPackets.length]);

  // Reset inspection state ONLY when selected packet number changes (prevents 85ms tick loop collapse)
  const selectedPktRef = useRef<QnxTracePacket | null>(null);
  selectedPktRef.current = selectedPacket;
  useEffect(() => {
    const pkt = selectedPktRef.current;
    if (!pkt) {
      setActiveSlice(null);
      return;
    }
    const initLayers: Record<string, boolean> = {};
    for (const layer of pkt.layers) {
      initLayers[layer.id] = layer.defaultOpen ?? true;
    }
    setExpandedLayers(initLayers);
    setActiveSlice(pkt.defaultSlice ?? null);
  }, [selectedPacket?.no]);

  // Clear stale Diff & Stream ONLY when trace epoch changes (scenario/source/reset/upload, NOT sandbox tick append)
  useEffect(() => {
    setDiffBasePkt(null);
    setDiffTargetPkt(null);
    setStreamCenterPkt(null);
    setActiveSlice(selectedPktRef.current?.defaultSlice ?? null);
  }, [traceEpoch, traceSource]);

  // Global Ctrl+F / Cmd+F focuses display filter even when 3D canvas had focus
  useEffect(() => {
    const onGlobalFind = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
        e.preventDefault();
        filterInputRef.current?.focus();
        filterInputRef.current?.select();
      }
    };
    window.addEventListener('keydown', onGlobalFind);
    return () => window.removeEventListener('keydown', onGlobalFind);
  }, []);

  // Close open Packet Diff or Follow IPC Stream modal cleanly on Escape before workbench resize
  useEffect(() => {
    if (!diffTargetPkt && !streamCenterPkt) return;
    const onEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        if (diffTargetPkt) setDiffTargetPkt(null);
        if (streamCenterPkt) setStreamCenterPkt(null);
      }
    };
    window.addEventListener('keydown', onEsc, true);
    return () => window.removeEventListener('keydown', onEsc, true);
  }, [diffTargetPkt, streamCenterPkt]);

  // Sync Crafter 40B hex from struct parameters
  const rebuildCraftHex = (
    target: 'motor' | 'brake',
    tick: number,
    srcPid: number,
    brakePct: number,
    torqueNm: number,
    aebActive: number,
  ) => {
    const bytes =
      target === 'motor'
        ? serializeAegisMotorCmd({
            tick,
            torqueCut: aebActive,
            sourcePid: srcPid,
            torqueNm,
            regenPct: torqueNm < 0 ? Math.min(100, Math.abs(torqueNm) * 0.4) : 0,
            targetSpeedMps: aebActive ? 0 : 25.5,
          }).bytes
        : serializeAegisCmd({
            tick,
            aebActive,
            sourcePid: srcPid,
            brakePct,
            motorTorqueNm: 0,
            steerRad: 0,
          }).bytes;
    setCraftHex(bytesToHexString(bytes));
    setCraftError('');
  };

  const openCrafterFromPacket = (pkt?: QnxTracePacket | null) => {
    const ev = pkt?.editableValues;
    const tgt: 'motor' | 'brake' =
      ev?.target ?? (pkt?.dst.includes('motor') || pkt?.op.includes('TORQUE') ? 'motor' : 'brake');
    const uid = ev?.uid ?? (pkt ? pkt.srcUid : 200);
    let t = pkt?.tick ?? 22;
    let spid = pkt?.srcPid && pkt.srcPid > 0 ? pkt.srcPid : uid === 200 ? 1036311 : 1036310;
    let bPct = ev?.brakePct ?? (tgt === 'brake' ? 0 : 90);
    let tNm = ev?.torqueNm ?? (tgt === 'motor' ? 350 : 0);
    let aeb = ev?.aebActive ?? ev?.torqueCut ?? 0;

    if (!ev && pkt?.rawBytes && pkt.rawBytes.length >= 40) {
      const dv = new DataView(pkt.rawBytes.buffer, pkt.rawBytes.byteOffset, pkt.rawBytes.byteLength);
      const rawTick = dv.getUint32(0, true);
      if (rawTick > 0) t = rawTick;
      aeb = dv.getUint32(4, true) ? 1 : 0;
      const rawPid = dv.getInt32(8, true);
      if (rawPid > 0) spid = rawPid;
      const val16 = dv.getFloat64(16, true);
      if (Number.isFinite(val16)) {
        if (tgt === 'motor') tNm = Number(val16.toFixed(1));
        else bPct = Number(val16.toFixed(1));
      }
    }

    setCraftTarget(tgt);
    setCraftUid(uid);
    setCraftTick(t);
    setCraftSrcPid(spid);
    setCraftBrakePct(bPct);
    setCraftTorqueNm(tNm);
    setCraftAebActive(aeb);
    rebuildCraftHex(tgt, t, spid, bPct, tNm, aeb);
    setCraftStatus('');
    setCrafterOpen(true);
  };

  useLayoutEffect(() => {
    if (!ctxMenu) {
      setCtxPos(null);
      return;
    }
    const el = ctxMenuRef.current;
    if (!el) return;
    const rect = el.getBoundingClientRect();
    const left = Math.max(8, Math.min(window.innerWidth - rect.width - 8, ctxMenu.x));
    const top = Math.max(8, Math.min(window.innerHeight - rect.height - 8, ctxMenu.y));
    setCtxPos({ left, top });
  }, [ctxMenu]);

  useEffect(() => {
    if (!ctxMenu) return;
    const onOutsideMouseDown = (e: MouseEvent) => {
      if (ctxMenuRef.current && ctxMenuRef.current.contains(e.target as Node)) return;
      setCtxMenu(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopImmediatePropagation();
        setCtxMenu(null);
      }
    };
    window.addEventListener('mousedown', onOutsideMouseDown);
    window.addEventListener('keydown', onKey, true);
    return () => {
      window.removeEventListener('mousedown', onOutsideMouseDown);
      window.removeEventListener('keydown', onKey, true);
    };
  }, [ctxMenu]);

  // Compute virtualized visible window
  const { visibleRows, topSpacerPx, bottomSpacerPx } = useMemo(() => {
    const total = sortedPackets.length;
    if (total === 0) {
      return { visibleRows: [] as QnxTracePacket[], topSpacerPx: 0, bottomSpacerPx: 0 };
    }
    const clampedScroll = Math.max(0, Math.min(scrollTop, Math.max(0, total * ROW_HEIGHT - viewportHeight + 28)));
    const visCount = Math.max(12, Math.ceil(viewportHeight / ROW_HEIGHT));
    const overscan = 8;
    const rawStart = Math.max(0, Math.min(Math.max(0, total - 1), Math.floor(clampedScroll / ROW_HEIGHT) - overscan));
    const rawEnd = Math.min(total, rawStart + visCount + overscan * 2);
    return {
      visibleRows: sortedPackets.slice(rawStart, rawEnd),
      topSpacerPx: rawStart * ROW_HEIGHT,
      bottomSpacerPx: Math.max(0, (total - rawEnd) * ROW_HEIGHT),
    };
  }, [sortedPackets, scrollTop, viewportHeight]);

  const toggleSort = (col: SortColumn) => {
    if (sortCol === col) {
      if (!sortAsc) {
        setSortCol(null);
        setSortAsc(true);
      } else {
        setSortAsc(false);
      }
    } else {
      setSortCol(col);
      setSortAsc(true);
    }
  };

  const handleShellKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'f') {
      e.preventDefault();
      filterInputRef.current?.focus();
      filterInputRef.current?.select();
    }
  };

  const handleTableKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    if (sortedPackets.length === 0) return;
    const curIdx = selectedIndex >= 0 ? selectedIndex : 0;
    if (e.key === 'ArrowDown') {
      e.preventDefault();
      e.stopPropagation();
      const next = sortedPackets[Math.min(sortedPackets.length - 1, curIdx + 1)];
      if (next) onSelectPacket(next);
    } else if (e.key === 'ArrowUp') {
      e.preventDefault();
      e.stopPropagation();
      const prev = sortedPackets[Math.max(0, curIdx - 1)];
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

  const handleSelectByteOffset = (absIdx: number) => {
    if (!selectedPacket) return;
    let bestLayerId: string | null = null;
    let bestField: StructFieldSlice | null = null;
    for (const layer of selectedPacket.layers) {
      for (const f of layer.fields) {
        if (f.length > 0 && absIdx >= f.offset && absIdx < f.offset + f.length) {
          if (!bestField || f.length <= bestField.length) {
            bestField = f;
            bestLayerId = layer.id;
          }
        }
      }
    }
    if (bestField && bestLayerId) {
      setExpandedLayers((prev) => ({ ...prev, [bestLayerId!]: true }));
      setActiveSlice({ offset: bestField.offset, length: bestField.length, name: bestField.name });
    } else {
      setActiveSlice({
        offset: absIdx,
        length: 1,
        name: `byte[0x${absIdx.toString(16).padStart(2, '0')}]`,
      });
    }
  };

  const handleHexDraftChange = (nextHex: string) => {
    setCraftHex(nextHex);
    if (nextHex.trim() && /[^0-9a-fA-F\s:,-]/.test(nextHex)) {
      setCraftError('Invalid hex characters — use hexadecimal digits 0-9, a-f only');
      return;
    }
    const clean = nextHex.replace(/[^0-9a-fA-F]/g, '');
    if (clean.length !== 80) {
      setCraftError(`Hex payload must be exactly 40 bytes (80 hex chars; got ${clean.length} chars / ${Math.floor(clean.length / 2)}B)`);
      return;
    }
    const bytes = hexStringToBytes(nextHex);
    if (bytes.length !== 40) {
      setCraftError(`Hex payload must be exactly 40 bytes (80 hex chars; got ${bytes.length}B)`);
      return;
    }
    setCraftError('');
    const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    setCraftTick(dv.getUint32(0, true));
    setCraftAebActive(dv.getUint32(4, true) ? 1 : 0);
    setCraftSrcPid(dv.getInt32(8, true));
    const val16 = dv.getFloat64(16, true);
    if (Number.isFinite(val16)) {
      if (craftTarget === 'motor') setCraftTorqueNm(Number(val16.toFixed(1)));
      else setCraftBrakePct(Number(val16.toFixed(1)));
    }
  };

  const handleInjectCrafted = async () => {
    if (!onInjectCommand) return;
    if (craftError) return;
    const cleanHex = craftHex.replace(/[^0-9a-fA-F]/g, '');
    const parsedBytes = craftHex ? hexStringToBytes(craftHex) : new Uint8Array(0);
    if (craftHex && (cleanHex.length !== 80 || parsedBytes.length !== 40)) {
      setCraftError(`Cannot inject: need exact 40B struct payload (currently ${cleanHex.length} hex chars / ${parsedBytes.length}B)`);
      return;
    }
    const defaultHex =
      craftTarget === 'motor'
        ? bytesToHexString(
            serializeAegisMotorCmd({
              tick: craftTick,
              torqueCut: craftAebActive,
              sourcePid: craftSrcPid,
              torqueNm: craftTorqueNm,
              regenPct: craftTorqueNm < 0 ? Math.min(100, Math.abs(craftTorqueNm) * 0.4) : 0,
              targetSpeedMps: craftAebActive ? 0 : 25.5,
            }).bytes,
          )
        : bytesToHexString(
            serializeAegisCmd({
              tick: craftTick,
              aebActive: craftAebActive,
              sourcePid: craftSrcPid,
              brakePct: craftBrakePct,
              motorTorqueNm: 0,
              steerRad: 0,
            }).bytes,
          );
    const hex = craftHex || defaultHex;
    const reply = await onInjectCommand({
      action: 'devctl',
      target: craftTarget,
      uid: craftUid,
      brake_pct: craftBrakePct,
      torque_nm: craftTorqueNm,
      aeb_active: craftAebActive,
      hex,
      summary: `Packet Crafter -> /dev/aegis/${craftTarget} (${craftTarget === 'motor' ? `${craftTorqueNm} N·m` : `${craftBrakePct}%`}, uid=${craftUid})`,
    });
    setCraftError('');
    setCraftStatus(reply);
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

  const authorized = isAuthorizedUidForTarget(craftTarget, craftUid);

  return (
    <div className="ws-dissector-shell" onKeyDown={handleShellKeyDown}>
      {/* Top Display Filter Toolbar */}
      <div className="ws-filter-bar">
        <div className={`ws-filter-input-wrap ${compiled.valid ? (filterExpr ? 'applied' : '') : 'invalid'}`}>
          <Search size={13} className="ws-filter-icon" />
          <input
            ref={filterInputRef}
            type="text"
            className="ws-filter-input mono"
            value={filterExpr}
            onClick={() => {
              setAcUserNavigated(false);
              setAcOpen(true);
            }}
            onFocus={() => {
              setAcUserNavigated(false);
              setAcOpen(true);
            }}
            onBlur={() => setTimeout(() => setAcOpen(false), 140)}
            onChange={(e) => {
              onFilterChange(e.target.value);
              setAcUserNavigated(false);
              setAcOpen(true);
            }}
            onKeyDown={(e) => {
              if (e.key === 'Escape') {
                if (acOpen) {
                  e.preventDefault();
                  e.stopPropagation();
                }
                setAcOpen(false);
                setAcUserNavigated(false);
                return;
              }
              if (e.key === 'Enter' && (!acOpen || !acUserNavigated || completions.length === 0)) {
                setAcOpen(false);
                return;
              }
              if (!acOpen || completions.length === 0) return;
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setAcUserNavigated(true);
                setAcIdx((i) => (i + 1) % completions.length);
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setAcUserNavigated(true);
                setAcIdx((i) => (i - 1 + completions.length) % completions.length);
              } else if (e.key === 'Tab' || (e.key === 'Enter' && acUserNavigated && completions[acIdx])) {
                const chosen = completions[acIdx];
                if (chosen) {
                  e.preventDefault();
                  applyCompletion(chosen);
                }
              }
            }}
            placeholder="Display filter (Ctrl+F)… err == EPERM || proto == PULSE || (uid == 200 && tick >= 20)"
            aria-label="QNX display filter"
            spellCheck={false}
          />
          {acOpen && completions.length > 0 && (
            <div className="ws-ac-dropdown" role="listbox" aria-label="Display filter completions">
              {completions.map((item, idx) => (
                <button
                  key={`${item.kind}-${item.label}`}
                  type="button"
                  role="option"
                  aria-selected={idx === acIdx}
                  className={`ws-ac-item ${idx === acIdx ? 'active' : ''}`}
                  onMouseDown={(e) => {
                    e.preventDefault();
                    applyCompletion(item);
                  }}
                >
                  <span className={`ws-ac-kind k-${item.kind} mono`}>{item.kind}</span>
                  <span className="ws-ac-lbl mono">{item.label}</span>
                  <span className="ws-ac-det muted-caption">{item.detail}</span>
                </button>
              ))}
            </div>
          )}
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

        {/* Quick Filter Chips (inline with the display filter — one compact toolbar) */}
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

        <button
          type="button"
          className={`pill-btn subtle ${followPlayhead ? 'active-pill' : ''}`}
          onClick={() => {
            const next = !followPlayhead;
            onFollowPlayheadChange(next);
            if (next) setLiveTail(false);
          }}
          title="Auto-select top kernel event when 3D simulation timeline moves"
        >
          <Crosshair size={12} />
          <span>Follow 3D</span>
        </button>

        <button
          type="button"
          className={`pill-btn subtle ${liveTail ? 'active-pill' : ''}`}
          onClick={() => {
            const next = !liveTail;
            setLiveTail(next);
            if (next) onFollowPlayheadChange(false);
          }}
          title="Auto-scroll virtualized stream to newest incoming packet"
        >
          <span>Live Tail</span>
        </button>

        {diffBasePkt && (
          <div style={{ display: 'inline-flex', gap: 4, alignItems: 'center' }}>
            <button
              type="button"
              className="pill-btn subtle active-pill"
              onClick={() => {
                if (selectedPacket) setDiffTargetPkt(selectedPacket);
              }}
              title={`Compare Diff Base #${diffBasePkt.no} against currently selected packet #${selectedPacket?.no ?? '?'}`}
            >
              <GitCompare size={12} />
              <span>Diff #{diffBasePkt.no} vs #{selectedPacket?.no ?? '?'}</span>
            </button>
            <button
              type="button"
              className="pill-btn subtle"
              onClick={() => {
                setDiffBasePkt(null);
                setDiffTargetPkt(null);
              }}
              title="Clear Diff Base (A)"
              aria-label="Clear Diff Base"
            >
              <X size={11} />
            </button>
          </div>
        )}

        {sortCol && (
          <button
            type="button"
            className="pill-btn subtle"
            onClick={() => setSortCol(null)}
            title="Reset packet capture order"
          >
            <ArrowDownUp size={12} />
            <span>Reset Sort</span>
          </button>
        )}

        <span className="ws-match-count mono">
          {filteredPackets.length.toLocaleString()} / {packets.length.toLocaleString()} frames
        </span>
      </div>

      {/* 3-Pane Debugger Layout */}
      <div className="ws-3pane">
        {/* Pane 1: Virtualized Packet List Table */}
        <div
          ref={listWrapRef}
          className={`ws-packet-list-wrap ${listDropHover ? 'drop-hover' : ''}`}
          tabIndex={0}
          onKeyDown={handleTableKeyDown}
          onScroll={(e) => {
            const el = e.currentTarget;
            setScrollTop(el.scrollTop);
            if (liveTail && el.scrollHeight - el.scrollTop - el.clientHeight > ROW_HEIGHT * 3) {
              setLiveTail(false);
            }
          }}
          onDragOver={(e) => {
            if (draggingFault || e.dataTransfer.types.includes('text/aegis-fault')) {
              e.preventDefault();
              e.dataTransfer.dropEffect = 'copy';
              if (!listDropHover) setListDropHover(true);
            }
          }}
          onDragLeave={() => setListDropHover(false)}
          onDrop={(e) => {
            e.preventDefault();
            setListDropHover(false);
            const dropped = (e.dataTransfer.getData('text/aegis-fault') as FaultChipId) || draggingFault;
            if (dropped) onDropFaultOnDebugger?.(dropped);
          }}
          aria-label="QNX kernel packet capture stream"
        >
          <table className="ws-packet-table">
            <thead>
              <tr>
                <th className="col-no sortable" onClick={() => toggleSort('no')}>
                  No.{sortCol === 'no' ? (sortAsc ? ' ▲' : ' ▼') : ''}
                </th>
                <th className="col-tick">Tick</th>
                <th className="col-delta sortable" onClick={() => toggleSort('delta')}>
                  Δt{sortCol === 'delta' ? (sortAsc ? ' ▲' : ' ▼') : ''}
                </th>
                <th className="col-time sortable" onClick={() => toggleSort('time')}>
                  Time{sortCol === 'time' ? (sortAsc ? ' ▲' : ' ▼') : ''}
                </th>
                <th className="col-src sortable" onClick={() => toggleSort('src')}>
                  Source{sortCol === 'src' ? (sortAsc ? ' ▲' : ' ▼') : ''}
                </th>
                <th className="col-dst">Destination</th>
                <th className="col-proto sortable" onClick={() => toggleSort('proto')}>
                  Proto{sortCol === 'proto' ? (sortAsc ? ' ▲' : ' ▼') : ''}
                </th>
                <th className="col-op">Op / Devctl</th>
                <th className="col-err sortable" onClick={() => toggleSort('err')}>
                  Status{sortCol === 'err' ? (sortAsc ? ' ▲' : ' ▼') : ''}
                </th>
                <th className="col-len">Len</th>
                <th className="col-info">Info</th>
              </tr>
            </thead>
            <tbody>
              {sortedPackets.length === 0 ? (
                <tr>
                  <td colSpan={11} className="ws-empty-row">
                    No packets match filter <code>{filterExpr}</code>. Click <strong>All Frames</strong> to reset.
                  </td>
                </tr>
              ) : (
                <>
                  {topSpacerPx > 0 && (
                    <tr className="ws-virt-spacer" style={{ height: topSpacerPx }} aria-hidden="true">
                      <td colSpan={11} />
                    </tr>
                  )}
                  {visibleRows.map((pkt) => {
                    const isSel = selectedPacket?.no === pkt.no;
                    return (
                      <tr
                        key={pkt.no}
                        style={{ height: ROW_HEIGHT }}
                        className={`ws-pkt-row sev-${pkt.severity} ${isSel ? 'selected' : ''}`}
                        onClick={() => {
                          setAcOpen(false);
                          onSelectPacket(pkt);
                        }}
                        onContextMenu={(e) => {
                          e.preventDefault();
                          onSelectPacket(pkt);
                          setCtxMenu({ x: e.clientX, y: e.clientY, pkt });
                        }}
                      >
                        <td className="mono col-no">{pkt.no}</td>
                        <td className="mono col-tick">T{pkt.tick}</td>
                        <td className="mono col-delta">{formatDeltaUs(pkt.deltaUs)}</td>
                        <td className="mono col-time">{pkt.tSec < 10 ? pkt.tSec.toFixed(3) : pkt.tSec.toFixed(2)}s</td>
                        <td className="mono col-src" title={`${pkt.src} pid=${pkt.srcPid} uid=${pkt.srcUid} prio=${pkt.srcPrio}`}>
                          <span className="src-bin">{pkt.src}</span>
                          <span className="src-creds">·p{pkt.srcPrio}·u{pkt.srcUid}</span>
                        </td>
                        <td className="mono col-dst" title={pkt.dst}>{pkt.dst}</td>
                        <td className="col-proto">
                          <span className={`ws-proto-badge p-${pkt.proto.toLowerCase()}`}>{pkt.proto}</span>
                          {pkt.sourceTag && pkt.sourceTag !== 'derived' && (
                            <span className={`ws-src-tag t-${pkt.sourceTag} mono`}>
                              {pkt.sourceTag === 'wire' ? 'WIRE' : pkt.sourceTag === 'kev' ? 'KEV' : 'CRAFT'}
                            </span>
                          )}
                        </td>
                        <td className="mono col-op" title={pkt.op}>{pkt.op}</td>
                        <td className={`mono col-err ${pkt.errCode === 'EPERM' || pkt.errCode === 'ESRCH' || pkt.errCode === 'SIGKILL' || pkt.errCode === 'SIGSEGV' || pkt.errCode === 'COLLISION' || pkt.errCode === 'STALLED' ? 'err-text' : pkt.severity === 'allow' ? 'ok-text' : ''}`}>
                          {pkt.errCode}
                        </td>
                        <td className="mono col-len">{pkt.len}B</td>
                        <td className="col-info" title={pkt.info}>{pkt.info}</td>
                      </tr>
                    );
                  })}
                  {bottomSpacerPx > 0 && (
                    <tr className="ws-virt-spacer" style={{ height: bottomSpacerPx }} aria-hidden="true">
                      <td colSpan={11} />
                    </tr>
                  )}
                </>
              )}
            </tbody>
          </table>
        </div>

        {/* Pane 2 & 3: Protocol Tree / Packet Crafter (Left) + Hex/ASCII Payload (Right) */}
        <div className="ws-bottom-split">
          <div className="ws-proto-tree" aria-label="Protocol dissection tree">
            <div className="ws-subpane-head">
              <div className="ws-subpane-tabs">
                <button
                  type="button"
                  className={`ws-subpane-tab ${!crafterOpen ? 'active' : ''}`}
                  onClick={() => setCrafterOpen(false)}
                >
                  Dissection Tree
                </button>
                <button
                  type="button"
                  className={`ws-subpane-tab ${crafterOpen ? 'active' : ''}`}
                  onClick={() => openCrafterFromPacket(selectedPacket)}
                >
                  <Wrench size={11} />
                  <span>Packet Crafter (Inject)</span>
                </button>
              </div>
              {selectedPacket && !crafterOpen && (
                <span className="mono muted-caption ws-subpane-caption" title={`#${selectedPacket.no} · T${selectedPacket.tick} · ${selectedPacket.op}`}>
                  #{selectedPacket.no} · T{selectedPacket.tick} · {selectedPacket.op}
                </span>
              )}
            </div>

            {crafterOpen ? (
              <div className="ws-crafter-pane">
                <div className="ws-crafter-grid">
                  <label className="ws-craft-field">
                    <span className="mono">Target Device</span>
                    <select
                      value={craftTarget}
                      onChange={(e) => {
                        const tgt = e.target.value as 'motor' | 'brake';
                        setCraftTarget(tgt);
                        rebuildCraftHex(tgt, craftTick, craftSrcPid, craftBrakePct, craftTorqueNm, craftAebActive);
                      }}
                    >
                      <option value="motor">/dev/aegis/motor (aegis_motor_cmd_t)</option>
                      <option value="brake">/dev/aegis/actuator (aegis_cmd_t)</option>
                    </select>
                  </label>

                  <label className="ws-craft-field">
                    <span className="mono">Caller UID</span>
                    <input
                      type="number"
                      className="mono"
                      value={craftUid}
                      onChange={(e) => {
                        const uid = Math.max(0, Number(e.target.value) || 0);
                        const nextPid = uid === 200 ? 1036311 : 1036310;
                        setCraftUid(uid);
                        setCraftSrcPid(nextPid);
                        rebuildCraftHex(craftTarget, craftTick, nextPid, craftBrakePct, craftTorqueNm, craftAebActive);
                      }}
                    />
                  </label>

                  {craftTarget === 'motor' ? (
                    <label className="ws-craft-field">
                      <span className="mono">torque_nm (float64)</span>
                      <input
                        type="number"
                        step="10"
                        className="mono"
                        value={craftTorqueNm}
                        onChange={(e) => {
                          const v = Number(e.target.value) || 0;
                          setCraftTorqueNm(v);
                          rebuildCraftHex(craftTarget, craftTick, craftSrcPid, craftBrakePct, v, craftAebActive);
                        }}
                      />
                    </label>
                  ) : (
                    <label className="ws-craft-field">
                      <span className="mono">brake_pct (float64)</span>
                      <input
                        type="number"
                        min={0}
                        max={100}
                        step="5"
                        className="mono"
                        value={craftBrakePct}
                        onChange={(e) => {
                          const v = Number(e.target.value) || 0;
                          setCraftBrakePct(v);
                          rebuildCraftHex(craftTarget, craftTick, craftSrcPid, v, craftTorqueNm, craftAebActive);
                        }}
                      />
                    </label>
                  )}

                  <label className="ws-craft-field">
                    <span className="mono">aeb / cut (uint32)</span>
                    <select
                      value={craftAebActive}
                      onChange={(e) => {
                        const a = Number(e.target.value);
                        setCraftAebActive(a);
                        rebuildCraftHex(craftTarget, craftTick, craftSrcPid, craftBrakePct, craftTorqueNm, a);
                      }}
                    >
                      <option value={0}>0 (Override / Drive)</option>
                      <option value={1}>1 (AEB / Torque Cut)</option>
                    </select>
                  </label>
                </div>

                <label className="ws-craft-hex-wrap">
                  <span className="mono muted-caption">
                    40-Byte C11 Struct Hex (LE, edit directly — expected status:{' '}
                    <strong className={authorized ? 'ok-text' : 'err-text'}>
                      {authorized
                        ? `EOK (uid ${craftUid} holds aegis/${craftTarget}_write)`
                        : `EPERM (uid ${craftUid} lacks aegis/${craftTarget}_write)`}
                    </strong>
                    )
                  </span>
                  <textarea
                    className="ws-craft-hex mono"
                    rows={2}
                    value={craftHex}
                    onChange={(e) => handleHexDraftChange(e.target.value)}
                    spellCheck={false}
                    aria-label="Editable 40-byte QNX C11 devctl hex payload"
                  />
                </label>

                <div className="ws-crafter-footer">
                  <button type="button" className="ws-inject-btn" onClick={() => void handleInjectCrafted()}>
                    <Send size={12} />
                    <span>Inject into Kernel</span>
                  </button>
                  {craftError && <span className="mono err-text ws-craft-reply">{craftError}</span>}
                  {!craftError && craftStatus && (
                    <span className={`mono ws-craft-reply ${/\b(EPERM|EINVAL|ESRCH|Blocked|Denied|Error)\b/i.test(craftStatus) ? 'err-text' : 'ok-text'}`}>
                      {craftStatus}
                    </span>
                  )}
                </div>
              </div>
            ) : (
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
            )}
          </div>

          {/* Pane 3: Synchronized Hex + ASCII Inspector */}
          <div className="ws-hex-pane" aria-label="Hexadecimal byte inspector">
            <div className="ws-subpane-head">
              <span>{selectedPacket?.abiLabel ?? 'Packet Bytes'}</span>
              {activeSlice && activeSlice.length > 0 && (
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
                            onClick={() => hasByte && handleSelectByteOffset(absIdx)}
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
                            onClick={() => handleSelectByteOffset(absIdx)}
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

      {/* Context Menu */}
      {ctxMenu && (() => {
        const chEp = ctxMenu.pkt.dst.startsWith('/dev/')
          ? ctxMenu.pkt.dst
          : ctxMenu.pkt.src.startsWith('/dev/')
            ? ctxMenu.pkt.src
            : ctxMenu.pkt.dst;
        return (
        <div
          ref={ctxMenuRef}
          className="ws-context-menu"
          style={{
            left: ctxPos?.left ?? Math.min(window.innerWidth - 298, Math.max(8, ctxMenu.x)),
            top: ctxPos?.top ?? Math.min(window.innerHeight - 368, Math.max(8, ctxMenu.y)),
          }}
          role="menu"
        >
          <button
            type="button"
            className="ws-ctx-item"
            onClick={() => {
              onFilterChange(`pid == ${ctxMenu.pkt.srcPid}`);
              setCtxMenu(null);
            }}
          >
            Follow PID ({ctxMenu.pkt.srcPid})
          </button>
          <button
            type="button"
            className="ws-ctx-item"
            onClick={() => {
              onFilterChange(`src contains "${chEp}" || dst contains "${chEp}"`);
              setCtxMenu(null);
            }}
          >
            Follow Channel ({chEp})
          </button>
          <button
            type="button"
            className="ws-ctx-item"
            onClick={() => {
              onFilterChange(`err == "${ctxMenu.pkt.errCode}"`);
              setCtxMenu(null);
            }}
          >
            Apply Status Filter ({ctxMenu.pkt.errCode})
          </button>
          <button
            type="button"
            className="ws-ctx-item"
            onClick={() => {
              onFilterChange(`op == "${ctxMenu.pkt.op}"`);
              setCtxMenu(null);
            }}
          >
            Apply Op Filter ({ctxMenu.pkt.op})
          </button>
          <button
            type="button"
            className="ws-ctx-item"
            onClick={() => {
              onSelectPacket(ctxMenu.pkt);
              setCtxMenu(null);
            }}
          >
            Seek 3D to Tick (T{ctxMenu.pkt.tick})
          </button>
          <button
            type="button"
            className="ws-ctx-item"
            onClick={() => {
              setStreamCenterPkt(ctxMenu.pkt);
              setStreamCopied(false);
              setCtxMenu(null);
            }}
          >
            <MessageSquare size={11} style={{ marginRight: 5, verticalAlign: 'middle' }} />
            Follow IPC Stream (Modal)
          </button>
          <button
            type="button"
            className="ws-ctx-item"
            onClick={() => {
              setDiffBasePkt(ctxMenu.pkt);
              setCtxMenu(null);
            }}
          >
            <GitCompare size={11} style={{ marginRight: 5, verticalAlign: 'middle' }} />
            Mark #{ctxMenu.pkt.no} as Diff Base (A)
          </button>
          {diffBasePkt && (
            <button
              type="button"
              className="ws-ctx-item"
              onClick={() => {
                setDiffTargetPkt(ctxMenu.pkt);
                setCtxMenu(null);
              }}
            >
              <GitCompare size={11} style={{ marginRight: 5, verticalAlign: 'middle' }} />
              Compare #{diffBasePkt.no} vs #{ctxMenu.pkt.no}
            </button>
          )}
          <div className="ws-ctx-sep" />
          <button
            type="button"
            className="ws-ctx-item"
            onClick={() => {
              openCrafterFromPacket(ctxMenu.pkt);
              setCtxMenu(null);
            }}
          >
            Craft &amp; Inject Packet…
          </button>
          <button
            type="button"
            className="ws-ctx-item danger"
            onClick={() => {
              const s = `${ctxMenu.pkt.src} ${ctxMenu.pkt.dst}`.toLowerCase();
              if (s.includes('planner')) {
                void onInjectCommand?.({ action: 'segv', proc: 'planner', signal: 11, summary: 'Context menu SIGSEGV on aegis-planner' });
              } else if (s.includes('motor')) {
                void onInjectCommand?.({ action: 'devctl', target: 'motor', uid: 200, torque_nm: 350, aeb_active: 0, summary: 'Context menu spoof on /dev/aegis/motor' });
              } else if (s.includes('actuator') || s.includes('brake')) {
                void onInjectCommand?.({ action: 'devctl', target: 'brake', uid: 200, brake_pct: 0, aeb_active: 0, summary: 'Context menu spoof on /dev/aegis/actuator' });
              } else if (s.includes('infotainment')) {
                void onInjectCommand?.({ action: 'hog', uid: 200, summary: 'Context menu CPU flood on aegis-infotainment' });
              } else if (s.includes('mono')) {
                void onInjectCommand?.({ action: 'kill', proc: 'mono', signal: 9, summary: 'Context menu SIGKILL on aegis-mono' });
              } else {
                void onInjectCommand?.({ action: 'kill', proc: 'lidar', signal: 9, summary: 'Context menu SIGKILL on aegis-lidar' });
              }
              setCtxMenu(null);
            }}
          >
            Inject Fault on {ctxMenu.pkt.src}
          </button>
          <button
            type="button"
            className="ws-ctx-item"
            onClick={() => {
              void copyTextSafe(bytesToHexString(ctxMenu.pkt.rawBytes));
              setCtxMenu(null);
            }}
          >
            Copy Packet Hex ({ctxMenu.pkt.rawBytes.length}B)
          </button>
        </div>
        );
      })()}
      {/* Packet Diff Modal (A vs B C11 Fields & Byte-by-Byte Hex) */}
      {diffBasePkt && diffTargetPkt && (
        <div className="ws-modal-backdrop" onClick={() => setDiffTargetPkt(null)}>
          <div className="ws-modal" role="dialog" aria-label="QNX Packet Comparison" onClick={(e) => e.stopPropagation()}>
            <div className="ws-modal-head">
              <div className="ws-modal-title">
                <GitCompare size={14} className="accent-teal-icon" />
                <span>
                  Packet Diff: #{diffBasePkt.no} (T{diffBasePkt.tick} {diffBasePkt.op}) vs #{diffTargetPkt.no} (T{diffTargetPkt.tick} {diffTargetPkt.op})
                </span>
              </div>
              <button type="button" className="ws-modal-close" onClick={() => setDiffTargetPkt(null)} aria-label="Close diff modal">
                <X size={14} />
              </button>
            </div>
            <div className="ws-modal-body">
              <div className="ws-diff-section-title">C11 Field &amp; Metadata Diffs</div>
              <table className="ws-diff-table mono">
                <thead>
                  <tr>
                    <th>Field</th>
                    <th>Base #{diffBasePkt.no}</th>
                    <th>Target #{diffTargetPkt.no}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr className={diffBasePkt.errCode !== diffTargetPkt.errCode ? 'diff-changed' : ''}>
                    <td>errno / status</td>
                    <td>{diffBasePkt.errCode}</td>
                    <td>{diffTargetPkt.errCode}</td>
                  </tr>
                  <tr className={diffBasePkt.srcUid !== diffTargetPkt.srcUid || diffBasePkt.srcPrio !== diffTargetPkt.srcPrio ? 'diff-changed' : ''}>
                    <td>caller uid / prio</td>
                    <td>u{diffBasePkt.srcUid} p{diffBasePkt.srcPrio}</td>
                    <td>u{diffTargetPkt.srcUid} p{diffTargetPkt.srcPrio}</td>
                  </tr>
                  {diffRows.map((row) => (
                    <tr key={row.key} className={row.changed ? 'diff-changed' : ''}>
                      <td>{row.key}</td>
                      <td>{row.a}</td>
                      <td>{row.b}</td>
                    </tr>
                  ))}
                </tbody>
              </table>

              <div className="ws-diff-section-title" style={{ marginTop: 12 }}>
                Byte-Level Hex Diff ({diffBasePkt.rawBytes.length}B vs {diffTargetPkt.rawBytes.length}B)
              </div>
              <div className="ws-diff-hex mono">
                {Array.from({ length: Math.max(diffBasePkt.rawBytes.length, diffTargetPkt.rawBytes.length) }).map((_, idx) => {
                  const ba = diffBasePkt.rawBytes[idx];
                  const bb = diffTargetPkt.rawBytes[idx];
                  const changed = ba !== bb;
                  return (
                    <span key={idx} className={`ws-diff-byte ${changed ? 'changed' : ''}`} title={`offset 0x${idx.toString(16).padStart(2, '0')}`}>
                      {ba !== undefined ? toHexByte(ba) : '--'}→{bb !== undefined ? toHexByte(bb) : '--'}
                    </span>
                  );
                })}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Follow IPC Stream Modal */}
      {streamCenterPkt && (
        <div className="ws-modal-backdrop" onClick={() => setStreamCenterPkt(null)}>
          <div className="ws-modal" role="dialog" aria-label="Follow QNX IPC Stream" onClick={(e) => e.stopPropagation()}>
            <div className="ws-modal-head">
              <div className="ws-modal-title">
                <MessageSquare size={14} className="accent-teal-icon" />
                <span>
                  Follow IPC Stream: {streamCenterPkt.src} ↔ {streamCenterPkt.dst} ({streamPackets.length} frames)
                </span>
              </div>
              <div style={{ display: 'flex', gap: 8, alignItems: 'center' }}>
                <button
                  type="button"
                  className="pill-btn subtle"
                  onClick={() => {
                    const txt = streamPackets
                      .map((p) => `#${p.no} T${p.tick} ${p.src} -> ${p.dst} [${p.op}] ${p.errCode} | ${p.info}`)
                      .join('\n');
                    void copyTextSafe(txt).then((ok) => {
                      if (ok) setStreamCopied(true);
                    });
                  }}
                >
                  <Copy size={12} />
                  <span>{streamCopied ? 'Copied!' : 'Copy Stream'}</span>
                </button>
                <button type="button" className="ws-modal-close" onClick={() => setStreamCenterPkt(null)} aria-label="Close stream modal">
                  <X size={14} />
                </button>
              </div>
            </div>
            <div className="ws-modal-body ws-stream-list">
              {streamPackets.slice(0, 120).map((p) => {
                const isOutbound = p.src === streamCenterPkt.src;
                return (
                  <button
                    key={p.no}
                    type="button"
                    className={`ws-stream-item ${isOutbound ? 'out' : 'in'} sev-${p.severity}`}
                    onClick={() => {
                      if (filterExpr && !filteredPackets.some((fp) => fp.no === p.no)) {
                        onFilterChange('');
                      }
                      onSelectPacket(p);
                      setStreamCenterPkt(null);
                    }}
                  >
                    <div className="ws-stream-meta mono">
                      <span>#{p.no} · T{p.tick} · {(p.tUs ?? p.tSec * 1e6).toFixed(0)}µs</span>
                      <span className={p.errCode === 'EPERM' || p.errCode === 'ESRCH' ? 'err-text' : 'ok-text'}>{p.errCode}</span>
                    </div>
                    <div className="ws-stream-body mono">
                      {p.src} {isOutbound ? '━━▶' : '◀━━'} {p.dst} · <strong>{p.op}</strong> ({p.len}B)
                    </div>
                    <div className="ws-stream-info">{p.info}</div>
                  </button>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
