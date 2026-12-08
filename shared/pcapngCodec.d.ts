export function encodePcapng(
  packets: Array<Record<string, unknown>>,
  meta?: { os?: string; app?: string; iface?: string },
): Uint8Array;

export function decodePcapng(
  input: Uint8Array | ArrayBuffer,
  options?: { maxPackets?: number },
): {
  interfaces: Array<{ linkType: number; snapLen: number; tsBase?: 2 | 10; tsExponent?: number }>;
  packets: Array<{
    no: number;
    frameIndex: number;
    tick: number;
    tSec: number;
    tUs?: number;
    deltaUs?: number;
    arch: 'qnx' | 'mono';
    proto: string;
    severity: 'nominal' | 'allow' | 'warn' | 'crit';
    src: string;
    srcPid: number;
    srcUid: number;
    srcPrio: number;
    dst: string;
    dstPid?: number;
    op: string;
    errCode: string;
    sigNum: number;
    abilityName: string;
    abilityMask: string;
    len: number;
    info: string;
    rawBytes: Uint8Array;
    abiLabel: string;
    sourceTag?: 'wire' | 'kev' | 'crafted' | 'derived';
    corrId?: number;
    kevClass?: number;
    kevEvent?: number;
    cpu?: number;
    dcmd?: number;
    defaultSlice?: { offset: number; length: number; name: string };
    layers: Array<{
      id: string;
      title: string;
      badge?: string;
      defaultOpen?: boolean;
      fields: Array<{
        name: string;
        cType: string;
        value: string;
        offset: number;
        length: number;
        note?: string;
      }>;
    }>;
  }>;
  littleEndian: boolean;
};

export interface PcapngStructField {
  name: string;
  cType: string;
  value: string;
  offset: number;
  length: number;
  note?: string;
}

export function buildPcapngStructLayers(
  structId: number,
  rawBytes: Uint8Array,
  meta: Record<string, unknown>,
): {
  defaultSlice: { offset: number; length: number; name: string };
  layers: Array<{
    id: string;
    title: string;
    badge?: string;
    defaultOpen?: boolean;
    fields: PcapngStructField[];
  }>;
};
