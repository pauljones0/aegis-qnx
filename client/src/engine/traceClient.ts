import type { TraceWorkerRequest, TraceWorkerResponse } from './traceWorker';

export interface TraceWorkerStats {
  started: number;
  completed: number;
  aborted: number;
  active: number;
  maxConcurrent: number;
}

declare global {
  interface Window {
    __aegisTraceWorkerStats?: TraceWorkerStats;
  }
}

function stats(): TraceWorkerStats {
  window.__aegisTraceWorkerStats ??= {
    started: 0,
    completed: 0,
    aborted: 0,
    active: 0,
    maxConcurrent: 0,
  };
  return window.__aegisTraceWorkerStats;
}

export function runTraceTask<T>(request: TraceWorkerRequest, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(new DOMException('Trace operation aborted', 'AbortError'));
  const worker = new Worker(new URL('./traceWorker.ts', import.meta.url), {
    type: 'module',
    name: 'aegis-trace-codec',
  });
  const counters = stats();
  counters.started += 1;
  counters.active += 1;
  counters.maxConcurrent = Math.max(counters.maxConcurrent, counters.active);

  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void) => {
      if (settled) return;
      settled = true;
      counters.active -= 1;
      signal?.removeEventListener('abort', onAbort);
      worker.terminate();
      callback();
    };
    const onAbort = () => {
      counters.aborted += 1;
      finish(() => reject(new DOMException('Trace operation aborted', 'AbortError')));
    };
    worker.onmessage = (event: MessageEvent<TraceWorkerResponse>) => {
      const response = event.data;
      if (response.ok) {
        finish(() => {
          counters.completed += 1;
          resolve(response.data as T);
        });
      } else {
        finish(() => reject(new Error(response.error)));
      }
    };
    worker.onerror = (event) => {
      finish(() => reject(new Error(event.message || 'Trace worker failed')));
    };
    worker.onmessageerror = () => {
      finish(() => reject(new Error('Trace worker message could not be deserialized')));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    const transfer: Transferable[] = 'buffer' in request ? [request.buffer] : [];
    try {
      worker.postMessage(request, transfer);
    } catch (error) {
      finish(() => reject(error instanceof Error ? error : new Error('Trace worker postMessage failed')));
    }
  });
}
