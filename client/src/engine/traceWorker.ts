import { parseKev } from '../../../shared/kevParser';
import { decodePcapng, encodePcapng } from '../../../shared/pcapngCodec';
import { exportPacketsToCsv, type QnxTracePacket } from '../data/qnxDissector';

export type TraceWorkerRequest =
  | { kind: 'parse-kev'; buffer: ArrayBuffer; sourceFile: string }
  | { kind: 'decode-pcapng'; buffer: ArrayBuffer }
  | {
      kind: 'encode-pcapng';
      packets: Array<Record<string, unknown>>;
      metadata: { os: string; app: string };
    }
  | { kind: 'csv'; packets: QnxTracePacket[] };

export type TraceWorkerResponse =
  | { ok: true; data: unknown }
  | { ok: false; error: string };

const workerScope = self as unknown as {
  onmessage: ((event: MessageEvent<TraceWorkerRequest>) => void) | null;
  postMessage: (message: TraceWorkerResponse, transfer?: Transferable[]) => void;
};

function collectPacketBuffers(packets: QnxTracePacket[]): ArrayBuffer[] {
  const buffers = new Set<ArrayBuffer>();
  for (const packet of packets) {
    if (packet.rawBytes?.buffer instanceof ArrayBuffer) buffers.add(packet.rawBytes.buffer);
  }
  return Array.from(buffers);
}

workerScope.onmessage = (event) => {
  const request = event.data;
  try {
    let data: unknown;
    let transfer: Transferable[] = [];
    if (request.kind === 'parse-kev') {
      const parsed = parseKev(request.buffer, {
        sourceFile: request.sourceFile,
        maxEvents: 500000,
      });
      data = parsed.packets;
      transfer = collectPacketBuffers(parsed.packets as QnxTracePacket[]);
    } else if (request.kind === 'decode-pcapng') {
      const decoded = decodePcapng(request.buffer);
      data = decoded.packets;
      transfer = collectPacketBuffers(decoded.packets as QnxTracePacket[]);
    } else if (request.kind === 'encode-pcapng') {
      const encoded = encodePcapng(request.packets, request.metadata);
      const buffer = encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength);
      data = buffer;
      transfer = [buffer];
    } else {
      data = exportPacketsToCsv(request.packets);
    }
    workerScope.postMessage({ ok: true, data }, transfer);
  } catch (error) {
    workerScope.postMessage({
      ok: false,
      error: error instanceof Error ? error.message : 'Trace worker operation failed',
    });
  }
};
