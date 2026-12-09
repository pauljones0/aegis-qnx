import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { parseKev } from '../shared/kevParser.mjs';

/**
 * Serialized line-delimited JSON TCP/serial client for AegisQNX `aegis-guardian`
 * running inside either local QNX 8.0 QEMU (`/dev/ser2` -> `127.0.0.1:9101`) or a remote QNX target (`--port`).
 */
const GUARDIAN_MAX_LINE_BYTES = 2 * 1024 * 1024;
const QCONN_RAW_LIMIT = 64 * 1024;
const QCONN_CHUNKS_LIMIT = 4 * 1024 * 1024;
const PROCESS_OUTPUT_LIMIT = 25 * 1024 * 1024;
const LOG_TAIL_LIMIT = 32 * 1024;

function validPort(value) {
  let port;
  if (typeof value === 'number') port = value;
  else if (typeof value === 'string' && /^\d+$/.test(value)) port = Number(value);
  else throw new Error(`Invalid port '${value}': expected 1..65535`);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid port '${value}': expected 1..65535`);
  }
  return port;
}

function validHost(value) {
  if (typeof value !== 'string') throw new Error('Target host must be a string');
  const host = value.trim();
  if (!host || host.length > 253 || /[\s\x00-\x1f\x7f]/.test(host) || host.startsWith('-')) {
    throw new Error('Invalid target host');
  }
  if (net.isIP(host) === 0 && !/^[A-Za-z0-9._:-]+$/.test(host)) throw new Error('Invalid target host');
  return host;
}

function appendTail(previous, chunk, limit = LOG_TAIL_LIMIT) {
  return (previous + chunk.toString('utf8')).slice(-limit);
}

export class QnxGuardianClient {
  constructor(host, port) {
    this.host = validHost(host);
    this.port = validPort(port);
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.waiter = null;
    this.mutex = Promise.resolve();
    this.connectPromise = null;
    this.pendingSocket = null;
  }

  get isConnected() {
    return Boolean(this.socket && !this.socket.destroyed && this.socket.writable);
  }

  rejectWaiter(err) {
    const waiter = this.waiter;
    this.waiter = null;
    if (waiter) waiter.reject(err);
  }

  resetSocket(sock, err) {
    if (sock && this.socket !== sock) return;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.rejectWaiter(err);
    if (sock && !sock.destroyed) sock.destroy();
  }

  async connect(timeoutMs = 5000) {
    if (this.isConnected) return;
    if (this.connectPromise) return await this.connectPromise;
    const pending = new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      this.pendingSocket = sock;
      sock.setNoDelay(true);
      let connected = false;
      const startupError = (err) => {
        clearTimeout(timer);
        if (!connected) {
          if (this.pendingSocket === sock) this.pendingSocket = null;
          sock.destroy();
          reject(err);
        }
      };
      const startupClose = () => {
        if (!connected) {
          clearTimeout(timer);
          if (this.pendingSocket === sock) this.pendingSocket = null;
          reject(new Error('QNX guardian socket closed during connect'));
        }
      };
      const timer = setTimeout(() => {
        startupError(new Error(`Timed out connecting to QNX guardian at ${this.host}:${this.port}`));
      }, timeoutMs);
      sock.once('error', startupError);
      sock.once('close', startupClose);
      sock.once('connect', () => {
        clearTimeout(timer);
        if (this.pendingSocket !== sock) {
          connected = true;
          sock.destroy();
          reject(new Error('QNX guardian client closed during connect'));
          return;
        }
        this.pendingSocket = null;
        connected = true;
        sock.off('error', startupError);
        sock.off('close', startupClose);
        this.socket = sock;
        this.buffer = Buffer.alloc(0);
        sock.on('data', (chunk) => {
          if (this.socket !== sock) return;
          this.buffer = this.buffer.length === 0 ? chunk : Buffer.concat([this.buffer, chunk]);
          this.flushLines();
          if (this.buffer.length > GUARDIAN_MAX_LINE_BYTES) {
            this.resetSocket(sock, new Error('QNX guardian line exceeds 2 MiB'));
          }
        });
        sock.on('error', (err) => this.resetSocket(sock, err));
        sock.on('close', () => this.resetSocket(sock, new Error('QNX guardian socket closed')));
        resolve();
      });
    });
    this.connectPromise = pending;
    try {
      await pending;
    } finally {
      if (this.connectPromise === pending) this.connectPromise = null;
    }
  }

  flushLines() {
    while (this.buffer.includes(0x0a)) {
      const nl = this.buffer.indexOf(0x0a);
      if (nl > GUARDIAN_MAX_LINE_BYTES) {
        this.resetSocket(this.socket, new Error('QNX guardian line exceeds 2 MiB'));
        return;
      }
      const line = this.buffer.subarray(0, nl).toString('utf8').trim();
      this.buffer = this.buffer.subarray(nl + 1);
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      const waiter = this.waiter;
      if (!waiter) continue;
      let matches = true;
      try {
        matches = waiter.predicate ? Boolean(waiter.predicate(parsed)) : true;
      } catch (err) {
        this.waiter = null;
        waiter.reject(err);
        continue;
      }
      if (!matches) continue;
      this.waiter = null;
      waiter.resolve(parsed);
    }
  }

  close() {
    const pending = this.pendingSocket;
    this.pendingSocket = null;
    this.connectPromise = null;
    if (pending) pending.destroy();
    const sock = this.socket;
    this.socket = null;
    this.buffer = Buffer.alloc(0);
    this.rejectWaiter(new Error('QNX guardian client closed'));
    if (sock) sock.destroy();
  }

  request(payload, predicate = null, timeoutMs = 8000) {
    const run = async () => {
      await this.connect();
      return await new Promise((resolve, reject) => {
        const sock = this.socket;
        if (!sock || !sock.writable) {
          reject(new Error('QNX guardian socket unavailable'));
          return;
        }
        const waiter = {
          predicate,
          resolve: (val) => {
            clearTimeout(timer);
            resolve(val);
          },
          reject: (err) => {
            clearTimeout(timer);
            reject(err);
          },
        };
        const timer = setTimeout(() => {
          if (this.waiter === waiter) this.waiter = null;
          this.resetSocket(sock, new Error(`QNX request timeout (${payload.type})`));
          reject(new Error(`QNX request timeout (${payload.type})`));
        }, timeoutMs);
        this.waiter = waiter;
        try {
          sock.write(`${JSON.stringify(payload)}\n`);
          this.flushLines();
        } catch (err) {
          clearTimeout(timer);
          if (this.waiter === waiter) this.waiter = null;
          this.resetSocket(sock, err);
          reject(err);
        }
      });
    };
    const next = this.mutex.then(run, run);
    this.mutex = next.catch(() => {});
    return next;
  }
}

function stripTelnetIac(buf, state) {
  const data = state.pending.length > 0 ? Buffer.concat([state.pending, buf]) : buf;
  state.pending = Buffer.alloc(0);
  const out = [];
  for (let i = 0; i < data.length; i += 1) {
    if (state.inSubnegotiation) {
      if (data[i] !== 0xff) continue;
      if (i + 1 >= data.length) {
        state.pending = data.subarray(i);
        break;
      }
      const command = data[i + 1];
      i += 1;
      if (command === 0xf0) state.inSubnegotiation = false;
      continue;
    }
    if (data[i] !== 0xff) {
      out.push(data[i]);
      continue;
    }
    if (i + 1 >= data.length) {
      state.pending = data.subarray(i);
      break;
    }
    const command = data[i + 1];
    if (command === 0xff) {
      out.push(0xff);
      i += 1;
    } else if (command === 0xfa) {
      state.inSubnegotiation = true;
      i += 1;
    } else if (command >= 0xfb && command <= 0xfe) {
      if (i + 2 >= data.length) {
        state.pending = data.subarray(i);
        break;
      }
      i += 2;
    } else {
      i += 1;
    }
  }
  return Buffer.from(out);
}

function parseQconnInfoLine(text) {
  const clean = text.replace(/[\r\n]+/g, ' ').trim();
  const kv = {};
  for (const part of clean.split(/\s+/)) {
    const eq = part.indexOf('=');
    if (eq > 0) {
      kv[part.slice(0, eq)] = part.slice(eq + 1);
    }
  }
  return { raw: clean, fields: kv };
}

function parseSinfoPids(buf) {
  const found = [];
  const seen = new Set();
  let cur = '';
  const flush = () => {
    if (cur.length >= 4) {
      const trimmed = cur.trim();
      if (
        (trimmed.startsWith('/proc/') ||
          trimmed.startsWith('proc/') ||
          trimmed.startsWith('/usr/') ||
          trimmed.startsWith('usr/') ||
          trimmed.startsWith('/sbin/') ||
          trimmed.startsWith('/bin/') ||
          trimmed.includes('aegis-')) &&
        !trimmed.includes(' ')
      ) {
        if (!seen.has(trimmed)) {
          seen.add(trimmed);
          found.push(trimmed);
        }
      }
    }
    cur = '';
  };
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i];
    if (b >= 0x20 && b <= 0x7e) cur += String.fromCharCode(b);
    else flush();
  }
  flush();
  return found;
}

/**
 * Lightweight QNX 8.0 `qconn` target protocol client (`host:8000` default).
 * Uses verified QNX 8.0 `qconn` framing: `Info\r\n`, `service sinfo\r\n`, `get pids\r\n`.
 */
export class QconnClient {
  constructor(host, port = 8000) {
    this.host = validHost(host);
    this.port = validPort(port);
  }

  async inspectTarget(timeoutMs = 12000) {
    return await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      const chunks = [];
      let rawAcc = Buffer.alloc(0);
      const telnetState = { pending: Buffer.alloc(0), inSubnegotiation: false };
      let stage = 'banner';
      let banner = '';
      let infoObj = { raw: '', fields: {} };
      let settleTimer = null;
      let settled = false;
      let chunkBytes = 0;
      let controlRawBytes = 0;

      const finish = (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(overallTimer);
        if (settleTimer) clearTimeout(settleTimer);
        sock.destroy();
        if (err) {
          reject(err);
          return;
        }
        if (!banner.trim()) {
          reject(new Error(`Empty or non-QCONN banner from ${this.host}:${this.port}`));
          return;
        }
        const pidBuf = Buffer.concat(chunks);
        const processes = parseSinfoPids(pidBuf);
        resolve({
          banner: banner.trim() || 'QCONN',
          services: 'cntl launcher sinfo file meminfo trace',
          info: infoObj.fields,
          infoText: infoObj.raw,
          processes,
          processCount: processes.length,
          sysinfo: [infoObj.raw, `Processes (${processes.length}):`, ...processes.slice(0, 48)].filter(Boolean).join('\n'),
        });
      };

      const overallTimer = setTimeout(
        () => finish(new Error(`qconn timeout connecting to ${this.host}:${this.port}`)),
        timeoutMs,
      );
      const writeCommand = (command) => {
        if (settled) return false;
        try {
          sock.write(command);
          return true;
        } catch (err) {
          finish(err);
          return false;
        }
      };

      sock.on('error', (err) => finish(err));
      sock.on('end', () => finish(null));
      sock.on('close', () => finish(null));
      sock.on('data', (rawChunk) => {
        if (settled) return;
        if (stage !== 'pids') {
          controlRawBytes += rawChunk.length;
          if (controlRawBytes > QCONN_RAW_LIMIT) {
            finish(new Error('qconn control response exceeds 64 KiB'));
            return;
          }
        }
        const cleanChunk = stripTelnetIac(rawChunk, telnetState);
        if (stage === 'pids') {
          chunkBytes += rawChunk.length;
          if (chunkBytes > QCONN_CHUNKS_LIMIT) {
            finish(new Error('qconn process response exceeds 4 MiB'));
            return;
          }
          if (cleanChunk.length > 0) chunks.push(cleanChunk);
          if (settleTimer) clearTimeout(settleTimer);
          settleTimer = setTimeout(() => finish(null), 500);
          return;
        }

        rawAcc = Buffer.concat([rawAcc, cleanChunk]);
        if (rawAcc.length > QCONN_RAW_LIMIT) {
          finish(new Error('qconn control response exceeds 64 KiB'));
          return;
        }

        if (stage === 'banner') {
          const text = rawAcc.toString('utf8');
          const m = text.match(/^QCONN(?:[ \t][^\r\n]*)?\r?\n/);
          if (m) {
            banner = 'QCONN';
            const byteConsume = Buffer.byteLength(text.slice(0, m.index + m[0].length), 'utf8');
            rawAcc = rawAcc.subarray(byteConsume);
            stage = 'info';
            if (!writeCommand('Info\r\n')) return;
          } else {
            if (rawAcc.includes(0x0a)) finish(new Error('Invalid QCONN banner'));
            return;
          }
        }

        if (stage === 'info') {
          const nlIdx = rawAcc.indexOf(0x0a);
          if (nlIdx >= 0) {
            const line = rawAcc.subarray(0, nlIdx + 1).toString('utf8');
            infoObj = parseQconnInfoLine(line);
            rawAcc = rawAcc.subarray(nlIdx + 1);
            stage = 'sinfo';
            if (!writeCommand('service sinfo\r\n')) return;
          } else {
            return;
          }
        }

        if (stage === 'sinfo') {
          const okMatch = rawAcc.toString('latin1').match(/(?:^|\r?\n)OK\r?\n/);
          if (okMatch) {
            const trailing = rawAcc.subarray(okMatch.index + okMatch[0].length);
            rawAcc = Buffer.alloc(0);
            stage = 'pids';
            if (trailing.length > 0) {
              chunkBytes += trailing.length;
              if (chunkBytes > QCONN_CHUNKS_LIMIT) {
                finish(new Error('qconn process response exceeds 4 MiB'));
                return;
              }
              chunks.push(trailing);
            }
            if (!writeCommand('get pids\r\n')) return;
            settleTimer = setTimeout(() => finish(null), 2500);
          }
        }
      });
    });
  }

  async pollSnapshot(timeoutMs = 12000) {
    let snap = await this.inspectTarget(timeoutMs);
    if (snap.processCount === 0) {
      await new Promise((r) => setTimeout(r, 250));
      snap = await this.inspectTarget(timeoutMs);
    }
    return {
      host: this.host,
      port: this.port,
      timestamp: new Date().toISOString(),
      ...snap,
    };
  }

  async listProcesses(timeoutMs = 5000) {
    const snap = await this.inspectTarget(timeoutMs);
    return snap.processes;
  }
}

function collectProcessOutput(proc, timeoutMs, maxBytes = PROCESS_OUTPUT_LIMIT) {
  return new Promise((resolve, reject) => {
    const stdout = [];
    const stderr = [];
    let total = 0;
    let failure = null;
    const timer = setTimeout(() => {
      failure = new Error(`Subprocess timed out after ${timeoutMs} ms`);
      proc.kill('SIGKILL');
    }, timeoutMs);
    const append = (target, chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        failure = new Error(`Subprocess output exceeds ${maxBytes} bytes`);
        proc.kill('SIGKILL');
        return;
      }
      target.push(chunk);
    };
    proc.stdout.on('data', (chunk) => append(stdout, chunk));
    proc.stderr.on('data', (chunk) => append(stderr, chunk));
    proc.on('error', (err) => {
      failure = err;
      proc.kill('SIGKILL');
    });
    proc.on('close', (code, signal) => {
      clearTimeout(timer);
      const errText = Buffer.concat(stderr).toString('utf8').trim();
      if (failure) reject(failure);
      else if (code !== 0) reject(new Error(errText || `Subprocess exited (code=${code}, signal=${signal})`));
      else resolve({ stdout: Buffer.concat(stdout), stderr: errText });
    });
  });
}

function signalProcessGroup(child, signal) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;
  if (child.pid && process.platform !== 'win32') {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch (err) {
      if (err?.code === 'ESRCH') return;
    }
  }
  try {
    child.kill(signal);
  } catch {
    // The process exited between the liveness check and signal.
  }
}

function terminateProcessGroup(child) {
  signalProcessGroup(child, 'SIGTERM');
  const killTimer = setTimeout(() => signalProcessGroup(child, 'SIGKILL'), 3000);
  killTimer.unref?.();
  child.once('exit', () => clearTimeout(killTimer));
}

function resolvePythonBin() {
  if (process.env.PYTHON) return process.env.PYTHON;
  for (const candidate of ['/usr/bin/python3', '/usr/local/bin/python3']) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return 'python3';
}

/**
 * Universal connector supporting:
 *  - `qemu`: Disposable local QNX 8.0 QEMU via `scripts/qemu-live.py`
 *  - `tcp_guardian`: Remote QNX 8.0 target running `aegis-guardian --port`
 *  - `qconn`: Any stock QNX 8.0 target running standard `qconn`
 *  - `ssh_tracelogger`: Remote QNX 8.0 target streaming `tracelogger -c -a -F 2 -f -` over SSH
 *  - `offline`: Zero-install mode using verified SHA-256 QNX 8.0 captures
 */
export class QnxTargetConnector extends EventEmitter {
  constructor({ rootDir, qnxPort = 9101 }) {
    super();
    this.rootDir = rootDir;
    this.qnxPort = validPort(qnxPort);
    this.mode = 'offline';
    this.host = '127.0.0.1';
    this.port = this.qnxPort;
    this.user = 'root';
    this.child = null;
    this.bootPromise = null;
    this.cancelBoot = null;
    this.ready = false;
    this.lastError = null;
    this.targetMeta = null;
    this.qconnTimer = null;
    this.guardian = new QnxGuardianClient('127.0.0.1', this.qnxPort);
    this.explicitOffline = true;
  }

  cleanupForMode(nextMode) {
    this.cancelBoot?.('QEMU boot cancelled');
    this.stopQconnPolling();
    this.guardian.close();
    if (nextMode === 'qemu') {
      this.guardian = new QnxGuardianClient('127.0.0.1', this.qnxPort);
    } else if (this.child) {
      terminateProcessGroup(this.child);
      this.child = null;
    }
    this.ready = false;
  }

  async canReachGuardian() {
    if (this.explicitOffline || this.mode === 'qconn' || this.mode === 'ssh_tracelogger') return false;
    const guardian = this.guardian;
    if (guardian.isConnected) return true;
    try {
      await guardian.connect(800);
      if (this.explicitOffline || this.guardian !== guardian || !guardian.isConnected) return false;
      this.ready = true;
      if (this.mode === 'offline') this.mode = 'qemu';
      return true;
    } catch {
      return false;
    }
  }

  status() {
    return {
      ok: true,
      mode: this.mode,
      host: this.host,
      port: this.port,
      qemuConnected: this.guardian.isConnected,
      qemuBooting: Boolean(this.bootPromise),
      transport: this.mode === 'qemu' ? 'serial' : this.mode,
      qnxRelease: 'QNX aegis-qnx 8.0.0 x86_64',
      targetMeta: this.targetMeta,
      error: this.lastError,
    };
  }

  async ensureQemuBooted() {
    if (this.bootPromise) {
      await this.bootPromise;
      return this.status();
    }
    this.explicitOffline = false;
    this.cleanupForMode('qemu');
    this.mode = 'qemu';
    this.host = '127.0.0.1';
    this.port = this.qnxPort;
    this.targetMeta = null;
    this.lastError = null;
    const guardian = this.guardian;
    let child = null;
    let timer = null;
    let settled = false;
    let resolveCurrentBoot;
    let rejectCurrentBoot;
    const currentBootPromise = new Promise((resolve, reject) => {
      resolveCurrentBoot = resolve;
      rejectCurrentBoot = reject;
    });
    this.bootPromise = currentBootPromise;
    this.cancelBoot = (reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (this.bootPromise === currentBootPromise) {
        this.bootPromise = null;
        this.cancelBoot = null;
      }
      if (this.child === child) this.child = null;
      if (child) terminateProcessGroup(child);
      guardian.close();
      rejectCurrentBoot(new Error(reason));
    };

    void (async () => {
      try {
        const reachable = await this.canReachGuardian();
        if (settled) return;
        if (reachable) {
          if (this.explicitOffline || this.guardian !== guardian) {
            settled = true;
            rejectCurrentBoot(new Error('QEMU boot cancelled'));
            return;
          }
          settled = true;
          this.host = '127.0.0.1';
          this.port = this.qnxPort;
          resolveCurrentBoot();
          return;
        }

        if (this.child) {
          terminateProcessGroup(this.child);
          this.child = null;
        }
        const pyBin = resolvePythonBin();
        const qemuScript = path.join(this.rootDir, 'scripts', 'qemu-live.py');
        child = spawn(pyBin, [qemuScript, '--port', String(this.qnxPort)], {
          cwd: this.rootDir,
          stdio: ['ignore', 'pipe', 'pipe'],
          detached: true,
        });
        this.child = child;
        let stdoutBuf = '';
        let stderrBuf = '';
        let markerSeen = false;

        timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          const isCurrent = this.child === child;
          const message = isCurrent ? 'Timed out booting QNX 8.0 QEMU guest' : 'QEMU boot cancelled';
          if (isCurrent) {
            this.ready = false;
            this.lastError = message;
          }
          terminateProcessGroup(child);
          guardian.close();
          rejectCurrentBoot(new Error(message));
        }, 180000);

        child.stdout.on('data', (chunk) => {
          if (this.child !== child || settled) return;
          stdoutBuf = appendTail(stdoutBuf, chunk);
          if (stdoutBuf.includes('AEGIS_QEMU_LIVE') && !markerSeen && !settled) {
            markerSeen = true;
            clearTimeout(timer);
            this.mode = 'qemu';
            this.host = '127.0.0.1';
            this.port = this.qnxPort;
            guardian.connect(5000).then(() => {
              if (settled) return;
              if (this.child !== child) {
                settled = true;
                guardian.close();
                rejectCurrentBoot(new Error('QEMU boot cancelled'));
                return;
              }
              settled = true;
              this.ready = true;
              resolveCurrentBoot();
            }, (err) => {
              if (settled) return;
              settled = true;
              const isCurrent = this.child === child;
              const message = isCurrent
                ? `QNX guardian did not connect after QEMU boot: ${err.message}`
                : 'QEMU boot cancelled';
              if (isCurrent) {
                this.ready = false;
                this.lastError = message;
              }
              terminateProcessGroup(child);
              guardian.close();
              rejectCurrentBoot(new Error(message));
            });
          }
        });

        child.stderr.on('data', (chunk) => {
          stderrBuf = appendTail(stderrBuf, chunk);
        });

        child.on('error', (err) => {
          clearTimeout(timer);
          const isCurrent = this.child === child;
          const message = isCurrent ? err.message : 'QEMU boot cancelled';
          if (isCurrent) {
            this.ready = false;
            this.child = null;
            if (!settled || this.lastError === null) this.lastError = message;
            if (this.guardian === guardian) guardian.close();
          }
          if (!settled) {
            settled = true;
            rejectCurrentBoot(new Error(message));
          }
        });

        child.on('exit', (code, sig) => {
          clearTimeout(timer);
          const isCurrent = this.child === child;
          const message = isCurrent
            ? stderrBuf.trim() || `qemu-live.py exited (code=${code}, sig=${sig})`
            : 'QEMU boot cancelled';
          if (isCurrent) {
            this.ready = false;
            this.child = null;
            if (!settled || this.lastError === null) this.lastError = message;
            if (this.guardian === guardian) guardian.close();
          }
          if (!settled) {
            settled = true;
            rejectCurrentBoot(new Error(message));
          }
        });
      } catch (err) {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          const isCurrent = this.child === child;
          const message = err instanceof Error ? err.message : String(err);
          if (isCurrent) {
            this.ready = false;
            this.child = null;
            this.lastError = message;
          }
          if (child) terminateProcessGroup(child);
          guardian.close();
          rejectCurrentBoot(err instanceof Error ? err : new Error(message));
        }
      }
    })();

    try {
      await currentBootPromise;
    } finally {
      if (this.bootPromise === currentBootPromise) {
        this.bootPromise = null;
        this.cancelBoot = null;
      }
    }
    return this.status();
  }

  /**
   * Connect to an external or local QNX 8.0 target.
   * @param {{ mode: 'qemu'|'tcp_guardian'|'qconn'|'ssh_tracelogger'|'offline'; host?: string; port?: number; user?: string }} cfg
   */
  async connectTarget(cfg) {
    const mode = cfg?.mode ?? 'qemu';
    if (!['qemu', 'tcp_guardian', 'qconn', 'ssh_tracelogger', 'offline'].includes(mode)) {
      throw new Error(`Unsupported target mode: ${mode}`);
    }
    const host = validHost(cfg?.host ?? '127.0.0.1');
    const userValue = cfg?.user ?? 'root';
    if (typeof userValue !== 'string') throw new Error('SSH username must be a string');
    const user = userValue.trim();

    if (mode === 'offline') {
      this.explicitOffline = true;
      this.cleanupForMode('offline');
      this.mode = 'offline';
      this.lastError = null;
      this.targetMeta = null;
      return this.status();
    }

    if (mode === 'qemu') {
      return await this.ensureQemuBooted();
    }

    if (mode === 'tcp_guardian') {
      const port = validPort(cfg?.port ?? 9100);
      const nextGuardian = new QnxGuardianClient(host, port);
      try {
        await nextGuardian.connect(5000);
      } catch (err) {
        nextGuardian.close();
        this.lastError = err instanceof Error ? err.message : String(err);
        throw err;
      }
      this.cleanupForMode('tcp_guardian');
      this.explicitOffline = false;
      this.mode = 'tcp_guardian';
      this.guardian = nextGuardian;
      this.host = host;
      this.port = port;
      this.ready = true;
      this.lastError = null;
      this.targetMeta = null;
      return this.status();
    }

    if (mode === 'qconn') {
      const port = validPort(cfg?.port ?? 8000);
      const qc = new QconnClient(host, port);
      let info;
      try {
        info = await qc.inspectTarget(6000);
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        throw err;
      }
      this.cleanupForMode('qconn');
      this.explicitOffline = false;
      this.mode = 'qconn';
      this.host = host;
      this.port = port;
      this.ready = false;
      this.lastError = null;
      this.targetMeta = {
        protocol: 'qconn',
        banner: info.banner,
        services: info.services,
        info: info.info,
        processCount: info.processCount,
        processes: info.processes,
        sysinfo: info.sysinfo.slice(0, 2500),
      };
      return this.status();
    }

    if (mode === 'ssh_tracelogger') {
      const port = validPort(cfg?.port ?? 22);
      if (host.startsWith('-') || user.startsWith('-') || !/^[A-Za-z0-9._:-]+$/.test(host) || (user && !/^[A-Za-z0-9._-]+$/.test(user))) {
        throw new Error('Invalid SSH host or username');
      }
      const targetSpec = user ? `${user}@${host}` : host;
      // Validate SSH target reachability and collect pidin + uname + tracelogger capability
      const probeProc = spawn('ssh', [
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=5',
        '-p', String(port),
        '--',
        targetSpec,
        'uname -a && pidin -f antWp | head -n 30 && slog2info | tail -n 20',
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      let probeResult;
      try {
        probeResult = await collectProcessOutput(probeProc, 15000);
      } catch (err) {
        this.lastError = err instanceof Error ? err.message : String(err);
        throw err;
      }
      const probeOut = probeResult.stdout.toString('utf8');

      this.cleanupForMode('ssh_tracelogger');
      this.explicitOffline = false;
      this.mode = 'ssh_tracelogger';
      this.host = host;
      this.port = port;
      this.user = user;
      this.lastError = null;
      this.targetMeta = {
        protocol: 'ssh+tracelogger',
        target: targetSpec,
        snapshot: probeOut.slice(0, 4000),
      };
      return this.status();
    }

    throw new Error(`Unsupported target mode: ${mode}`);
  }

  /**
   * Capture a bounded live `.kev` burst from an attached SSH target or active Guardian QEMU session.
   */
  async pullLiveKev(seconds = 2) {
    const durSec = typeof seconds === 'number'
      ? seconds
      : typeof seconds === 'string' && /^\d+(?:\.\d+)?$/.test(seconds) ? Number(seconds) : NaN;
    if (!Number.isFinite(durSec) || durSec <= 0 || durSec > 30) {
      throw new Error('Capture seconds must be a finite number in (0, 30]');
    }
    if (this.mode === 'ssh_tracelogger') {
      const host = validHost(this.host);
      const port = validPort(this.port || 22);
      if (this.user && (!/^[A-Za-z0-9._-]+$/.test(this.user) || this.user.startsWith('-'))) {
        throw new Error('Invalid SSH username');
      }
      const targetSpec = this.user ? `${this.user}@${host}` : host;
      const remotePath = `/dev/shmem/aegis_remote_${process.pid}_${randomBytes(6).toString('hex')}.kev`;
      const cmd = [
        `remote=${remotePath}`,
        `trap 'rm -f "$remote"' EXIT`,
        `tracelogger -a -F 2 -k 4 -b 16 -n 0 -f "$remote" &`,
        'trace_pid=$!',
        `sleep ${durSec.toFixed(2)}`,
        'kill -INT "$trace_pid"',
        'wait "$trace_pid"',
        'openssl base64 -in "$remote"',
      ].join('\n');
      const proc = spawn('ssh', [
        '-o', 'BatchMode=yes',
        '-o', 'ConnectTimeout=5',
        '-p', String(port),
        '--',
        targetSpec,
        cmd,
      ], { stdio: ['ignore', 'pipe', 'pipe'] });
      const result = await collectProcessOutput(proc, Math.ceil(durSec * 1000) + 15000);
      const b64 = result.stdout.toString('ascii').replace(/\s/g, '');
      if (b64.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(b64)) {
        throw new Error('Remote tracelogger returned invalid base64');
      }
      const kevBuf = Buffer.from(b64, 'base64');
      if (kevBuf.length > PROCESS_OUTPUT_LIMIT) throw new Error('Remote .kev exceeds 25 MiB');
      return parseKev(kevBuf, { sourceFile: `${targetSpec}:${remotePath}`, maxEvents: 500000 });
    }

    if (this.guardian.isConnected) {
      const started = await this.guardian.request(
        { type: 'trace_start', seconds: durSec },
        (m) => m.ack === 'trace_start' || typeof m.error === 'string',
        6000,
      );
      if (typeof started.error === 'string') throw new Error(`Guardian trace_start failed: ${started.error}`);
      await new Promise((r) => setTimeout(r, Math.max(400, Math.min(3500, durSec * 1000))));
      const stopped = await this.guardian.request(
        { type: 'trace_stop' },
        (m) => m.ack === 'trace_stop' || typeof m.error === 'string',
        6000,
      );
      if (typeof stopped.error === 'string') throw new Error(`Guardian trace_stop failed: ${stopped.error}`);

      const chunks = [];
      let offset = 0;
      let totalBytes = 0;
      let sawEof = false;
      for (let i = 0; i < 10000; i += 1) {
        const res = await this.guardian.request(
          { type: 'fetch_kev', offset, len: 3072 },
          (m) => m.ack === 'fetch_kev' || typeof m.error === 'string',
          8000,
        );
        if (typeof res.error === 'string') throw new Error(`Guardian fetch_kev failed: ${res.error}`);
        if (typeof res.data !== 'string' || !/^[A-Za-z0-9+/]*={0,2}$/.test(res.data) || res.data.length % 4 !== 0) {
          throw new Error('Guardian returned invalid base64 .kev chunk');
        }
        const nextOffset = Number(res.next_offset);
        if (!Number.isSafeInteger(nextOffset) || nextOffset < 0 || nextOffset > PROCESS_OUTPUT_LIMIT) {
          throw new Error('Guardian returned invalid or oversized .kev offset');
        }
        const chunk = Buffer.from(res.data, 'base64');
        if (res.bytes !== undefined && Number(res.bytes) !== chunk.length) {
          throw new Error('Guardian .kev chunk byte count mismatch');
        }
        if (totalBytes + chunk.length > PROCESS_OUTPUT_LIMIT) throw new Error('Live .kev exceeds 25 MiB');
        if (nextOffset !== offset + chunk.length) {
          throw new Error('Guardian .kev stream offset mismatch');
        }
        if (chunk.length > 0) {
          chunks.push(chunk);
          totalBytes += chunk.length;
        }
        if (res.eof === true) {
          sawEof = true;
          break;
        }
        if (chunk.length === 0) throw new Error('Guardian .kev stream did not advance');
        offset = nextOffset;
      }
      if (!sawEof) throw new Error('Guardian .kev stream exceeded its bounded chunk budget');
      const kevBuf = Buffer.concat(chunks, totalBytes);
      return parseKev(kevBuf, { sourceFile: 'live-qnx:/dev/shmem/aegis_live.kev', maxEvents: 500000 });
    }

    throw new Error('Live trace pull requires an active QNX QEMU, tcp_guardian, or ssh_tracelogger target');
  }

  startQconnPolling(onSnapshot, intervalMs = 4000) {
    this.stopQconnPolling();
    const port = this.mode === 'qconn' ? this.port : 8000;
    const host = this.host || '127.0.0.1';
    const qc = new QconnClient(host, port);
    let inFlight = false;
    this.qconnTimer = setInterval(async () => {
      if (inFlight) return;
      inFlight = true;
      try {
        const snap = await qc.pollSnapshot(4000);
        this.targetMeta = {
          ...(this.targetMeta ?? {}),
          protocol: 'qconn',
          banner: snap.banner,
          services: snap.services,
          info: snap.info,
          processCount: snap.processCount,
          processes: snap.processes,
          sysinfo: snap.sysinfo.slice(0, 2500),
        };
        onSnapshot(snap);
      } catch {
        // Target qconn temporarily unreachable
      } finally {
        inFlight = false;
      }
    }, intervalMs);
    this.qconnTimer.unref?.();
  }

  stopQconnPolling() {
    if (this.qconnTimer) {
      clearInterval(this.qconnTimer);
      this.qconnTimer = null;
    }
  }

  shutdown() {
    this.cancelBoot?.('QEMU boot cancelled');
    this.stopQconnPolling();
    this.guardian.close();
    if (this.child) {
      terminateProcessGroup(this.child);
      this.child = null;
    }
    this.ready = false;
  }
}
