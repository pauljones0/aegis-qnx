export interface KevHeader {
  raw: string;
  fields: Record<string, string>;
  date: string;
  bootDate: string;
  verMajor: number;
  verMinor: number;
  littleEndian: boolean;
  encoding: string;
  cyclesPerSec: number;
  cyclesPerSecBig: bigint;
  cpuNum: number;
  sysname: string;
  nodename: string;
  sysRelease: string;
  sysVersion: string;
  machine: string;
  kernelVersion: string;
  syspageLen: number;
  fileName: string;
  args: string;
  eventsOffset: number;
}

export interface KevParsedResult {
  header: KevHeader;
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
    threadId?: number;
    recordedPriority?: number;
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
  processMap: Array<{ pid: number; name: string }>;
  abilityMap: Array<{ id: number; name: string }>;
  summary: {
    sourceFile: string;
    rawRecordCount: number;
    packetCount: number;
    processCount: number;
    classCounts: Record<string, number>;
  };
}

export function parseKev(
  input: Uint8Array | ArrayBuffer,
  options?: { maxEvents?: number; sourceFile?: string; aegisUserEvents?: boolean },
): KevParsedResult;

export function parseTraceprinterOutput(text: string): {
  headerFields: Record<string, string>;
  events: Array<{
    tUs: number;
    cpu: number;
    className: string;
    eventName: string;
    detail: string;
  }>;
};
