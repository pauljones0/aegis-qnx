import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { parseKev } from '../shared/kevParser.mjs';

/**
 * Serialized line-delimited JSON TCP/serial client for AegisQNX `aegis-guardian`
 * running inside either local QNX 8.0 QEMU (`/dev/ser2` -> `127.0.0.1:9101`) or a remote QNX target (`--port`).
 */
export class QnxGuardianClient {
  constructor(host, port) {
    this.host = host;
    this.port = port;
    this.socket = null;
    this.buffer = '';
    this.waiter = null;
    this.mutex = Promise.resolve();
  }

  get isConnected() {
    return Boolean(this.socket && !this.socket.destroyed && this.socket.writable);
  }

  async connect(timeoutMs = 5000) {
    if (this.isConnected) return;
    await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      sock.setNoDelay(true);
      const timer = setTimeout(() => {
        sock.destroy();
        reject(new Error(`Timed out connecting to QNX guardian at ${this.host}:${this.port}`));
      }, timeoutMs);

      sock.once('connect', () => {
        clearTimeout(timer);
        this.socket = sock;
        this.buffer = '';
        sock.on('data', (chunk) => {
          this.buffer += chunk.toString('utf8');
          this.flushLines();
        });
        sock.on('error', (err) => {
          if (this.waiter) {
            const w = this.waiter;
            this.waiter = null;
            w.reject(err);
          }
          this.socket = null;
        });
        sock.on('close', () => {
          if (this.waiter) {
            const w = this.waiter;
            this.waiter = null;
            w.reject(new Error('QNX guardian socket closed'));
          }
          this.socket = null;
        });
        resolve();
      });

      sock.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  flushLines() {
    while (this.waiter && this.buffer.includes('\n')) {
      const nl = this.buffer.indexOf('\n');
      const line = this.buffer.slice(0, nl).trim();
      this.buffer = this.buffer.slice(nl + 1);
      if (!line) continue;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (this.waiter.predicate && !this.waiter.predicate(parsed)) {
        continue;
      }
      const w = this.waiter;
      this.waiter = null;
      w.resolve(parsed);
    }
  }

  close() {
    if (this.socket) {
      this.socket.destroy();
      this.socket = null;
    }
  }

  request(payload, predicate = null, timeoutMs = 8000) {
    const run = async () => {
      await this.connect();
      return await new Promise((resolve, reject) => {
        if (!this.socket || !this.socket.writable) {
          reject(new Error('QNX guardian socket unavailable'));
          return;
        }
        const timer = setTimeout(() => {
          if (this.waiter && this.waiter.reject) {
            this.waiter = null;
          }
          reject(new Error(`QNX request timeout (${payload.type})`));
        }, timeoutMs);

        this.waiter = {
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
        this.socket.write(`${JSON.stringify(payload)}\n`);
        this.flushLines();
      });
    };
    const next = this.mutex.then(run, run);
    this.mutex = next.catch(() => {});
    return next;
  }
}

function stripTelnetIac(buf) {
  const out = [];
  for (let i = 0; i < buf.length; i += 1) {
    if (buf[i] === 0xff && i + 2 < buf.length && buf[i + 1] >= 0xfb && buf[i + 1] <= 0xfe) {
      i += 2;
      continue;
    }
    out.push(buf[i]);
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
  for (let i = 0; i < buf.length; i += 1) {
    const b = buf[i];
    if (b >= 0x20 && b <= 0x7e) {
      cur += String.fromCharCode(b);
    } else {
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
    }
  }
  return found;
}

/**
 * Lightweight QNX 8.0 `qconn` target protocol client (`host:8000` default).
 * Uses verified QNX 8.0 `qconn` framing: `Info\r\n`, `service sinfo\r\n`, `get pids\r\n`.
 */
export class QconnClient {
  constructor(host, port = 8000) {
    this.host = host;
    this.port = port;
  }

  async inspectTarget(timeoutMs = 12000) {
    return await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      const chunks = [];
      let rawAcc = Buffer.alloc(0);
      let stage = 'banner';
      let banner = '';
      let infoObj = { raw: '', fields: {} };
      let settleTimer = null;
      let settled = false;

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

      sock.on('error', (err) => finish(err));
      sock.on('end', () => finish(null));
      sock.on('close', () => finish(null));
      sock.on('data', (rawChunk) => {
        if (stage === 'pids') {
          chunks.push(rawChunk);
          if (settleTimer) clearTimeout(settleTimer);
          settleTimer = setTimeout(() => finish(null), 500);
          return;
        }

        rawAcc = Buffer.concat([rawAcc, stripTelnetIac(rawChunk)]);

        if (stage === 'banner') {
          const text = rawAcc.toString('utf8');
          const m = text.match(/QCONN[^\r\n]*\r?\n/);
          if (m) {
            banner = 'QCONN';
            const byteConsume = Buffer.byteLength(text.slice(0, m.index + m[0].length), 'utf8');
            rawAcc = rawAcc.subarray(byteConsume);
            stage = 'info';
            sock.write('Info\r\n');
          } else {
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
            sock.write('service sinfo\r\n');
          } else {
            return;
          }
        }

        if (stage === 'sinfo') {
          const okCrLf = rawAcc.indexOf('OK\r\n');
          const okLf = okCrLf >= 0 ? -1 : rawAcc.indexOf('OK\n');
          const okIdx = okCrLf >= 0 ? okCrLf : okLf;
          const okLen = okCrLf >= 0 ? 4 : 3;
          if (okIdx >= 0) {
            const trailing = rawAcc.subarray(okIdx + okLen);
            rawAcc = Buffer.alloc(0);
            stage = 'pids';
            if (trailing.length > 0) {
              chunks.push(trailing);
            }
            sock.write('get pids\r\n');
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
    this.qnxPort = qnxPort;
    this.mode = 'offline';
    this.host = '127.0.0.1';
    this.port = qnxPort;
    this.user = 'root';
    this.child = null;
    this.sshProc = null;
    this.bootPromise = null;
    this.ready = false;
    this.lastError = null;
    this.targetMeta = null;
    this.qconnTimer = null;
    this.guardian = new QnxGuardianClient('127.0.0.1', qnxPort);
  }

  async canReachGuardian() {
    if (this.guardian.isConnected) return true;
    try {
      await this.guardian.connect(800);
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
      qemuConnected: this.ready || this.guardian.isConnected,
      qemuBooting: Boolean(this.bootPromise),
      sshStreaming: Boolean(this.sshProc && !this.sshProc.killed),
      transport: this.mode === 'qemu' ? 'serial' : this.mode,
      qnxRelease: 'QNX aegis-qnx 8.0.0 x86_64',
      targetMeta: this.targetMeta,
      error: this.lastError,
    };
  }

  async ensureQemuBooted() {
    if (await this.canReachGuardian()) {
      this.mode = 'qemu';
      return this.status();
    }
    if (this.bootPromise) {
      await this.bootPromise;
      return this.status();
    }

    this.lastError = null;
    this.bootPromise = new Promise((resolve, reject) => {
      const pyBin = resolvePythonBin();
      const qemuScript = path.join(this.rootDir, 'scripts', 'qemu-live.py');
      const child = spawn(pyBin, [qemuScript, '--port', String(this.qnxPort)], {
        cwd: this.rootDir,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      this.child = child;
      let stdoutBuf = '';
      let stderrBuf = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          this.lastError = 'Timed out booting QNX 8.0 QEMU guest';
          reject(new Error(this.lastError));
        }
      }, 180000);

      child.stdout.on('data', (chunk) => {
        const text = chunk.toString('utf8');
        stdoutBuf += text;
        if (stdoutBuf.includes('AEGIS_QEMU_LIVE') && !settled) {
          settled = true;
          clearTimeout(timer);
          this.ready = true;
          this.mode = 'qemu';
          this.host = '127.0.0.1';
          this.port = this.qnxPort;
          resolve();
        }
      });

      child.stderr.on('data', (chunk) => {
        stderrBuf += chunk.toString('utf8');
      });

      child.on('error', (err) => {
        clearTimeout(timer);
        this.ready = false;
        this.child = null;
        this.guardian.close();
        if (!settled) {
          settled = true;
          this.lastError = err.message;
          reject(err);
        }
      });

      child.on('exit', (code, sig) => {
        clearTimeout(timer);
        this.ready = false;
        this.child = null;
        this.guardian.close();
        if (!settled) {
          settled = true;
          this.lastError = stderrBuf.trim() || `qemu-live.py exited (code=${code}, sig=${sig})`;
          reject(new Error(this.lastError));
        }
      });
    }).finally(() => {
      this.bootPromise = null;
    });

    await this.bootPromise;
    this.guardian = new QnxGuardianClient('127.0.0.1', this.qnxPort);
    await this.guardian.connect(5000);
    return this.status();
  }

  /**
   * Connect to an external or local QNX 8.0 target.
   * @param {{ mode: 'qemu'|'tcp_guardian'|'qconn'|'ssh_tracelogger'|'offline'; host?: string; port?: number; user?: string }} cfg
   */
  async connectTarget(cfg) {
    const mode = cfg?.mode ?? 'qemu';
    const host = (cfg?.host ?? '127.0.0.1').trim();
    const user = (cfg?.user ?? 'root').trim();
    this.lastError = null;
    this.targetMeta = null;

    if (this.sshProc && !this.sshProc.killed) {
      this.sshProc.kill('SIGTERM');
      this.sshProc = null;
    }

    if (mode === 'offline') {
      this.guardian.close();
      this.ready = false;
      this.mode = 'offline';
      return this.status();
    }

    if (mode === 'qemu') {
      return await this.ensureQemuBooted();
    }

    if (mode === 'tcp_guardian') {
      const port = Number(cfg?.port ?? 9100);
      this.guardian.close();
      this.guardian = new QnxGuardianClient(host, port);
      await this.guardian.connect(5000);
      this.mode = 'tcp_guardian';
      this.host = host;
      this.port = port;
      this.ready = true;
      return this.status();
    }

    if (mode === 'qconn') {
      const port = Number(cfg?.port ?? 8000);
      const qc = new QconnClient(host, port);
      const info = await qc.inspectTarget(6000);
      this.mode = 'qconn';
      this.host = host;
      this.port = port;
      this.ready = false;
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
      const port = Number(cfg?.port ?? 22);
      if (host.startsWith('-') || user.startsWith('-') || !/^[A-Za-z0-9._:-]+$/.test(host) || (user && !/^[A-Za-z0-9._-]+$/.test(user))) {
        throw new Error('Invalid SSH host or username');
      }
      const targetSpec = user ? `${user}@${host}` : host;
      // Validate SSH target reachability and collect pidin + uname + tracelogger capability
      const probeOut = await new Promise((resolve, reject) => {
        const proc = spawn('ssh', [
          '-o', 'BatchMode=yes',
          '-o', 'ConnectTimeout=5',
          '-p', String(port),
          '--',
          targetSpec,
          'uname -a && pidin -f antWp | head -n 30 && slog2info | tail -n 20',
        ], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        proc.stdout.on('data', (c) => { out += c.toString('utf8'); });
        proc.stderr.on('data', (c) => { err += c.toString('utf8'); });
        proc.on('error', (e) => reject(e));
        proc.on('close', (code) => {
          if (code !== 0) reject(new Error(err.trim() || `SSH exited with code ${code}`));
          else resolve(out);
        });
      });

      this.mode = 'ssh_tracelogger';
      this.host = host;
      this.port = port;
      this.user = user;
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
    if (this.mode === 'ssh_tracelogger') {
      if (this.host.startsWith('-') || (this.user && this.user.startsWith('-'))) {
        throw new Error('Invalid SSH host or username');
      }
      const targetSpec = this.user ? `${this.user}@${this.host}` : this.host;
      const chunks = [];
      const kevBuf = await new Promise((resolve, reject) => {
        const cmd = `tracelogger -a -F 2 -k 4 -b 16 -n 8 -f /dev/shmem/aegis_remote.kev && openssl base64 -in /dev/shmem/aegis_remote.kev && rm -f /dev/shmem/aegis_remote.kev`;
        const proc = spawn('ssh', [
          '-o', 'BatchMode=yes',
          '-o', 'ConnectTimeout=5',
          '-p', String(this.port || 22),
          '--',
          targetSpec,
          cmd,
        ], { stdio: ['ignore', 'pipe', 'pipe'] });
        let err = '';
        proc.stdout.on('data', (c) => chunks.push(c));
        proc.stderr.on('data', (c) => { err += c.toString('utf8'); });
        proc.on('error', (e) => reject(e));
        proc.on('close', (code) => {
          if (code !== 0) reject(new Error(err.trim() || `Remote tracelogger failed (code=${code})`));
          else {
            const b64 = Buffer.concat(chunks).toString('ascii').replace(/[^A-Za-z0-9+/=]/g, '');
            resolve(Buffer.from(b64, 'base64'));
          }
        });
      });
      return parseKev(kevBuf, { sourceFile: `${targetSpec}:/dev/shmem/aegis_remote.kev`, maxEvents: 500000 });
    }

    if (this.guardian.isConnected) {
      const durSec = Number.isFinite(seconds) && seconds > 0 ? seconds : 2;
      await this.guardian.request({ type: 'trace_start', seconds: durSec }, (m) => m.ack === 'trace_start', 6000);
      await new Promise((r) => setTimeout(r, Math.max(400, Math.min(3500, durSec * 1000))));
      await this.guardian.request({ type: 'trace_stop' }, (m) => m.ack === 'trace_stop', 6000);

      const b64Parts = [];
      let offset = 0;
      for (let i = 0; i < 4000; i += 1) {
        const res = await this.guardian.request(
          { type: 'fetch_kev', offset, len: 3072 },
          (m) => m.ack === 'fetch_kev',
          8000,
        );
        if (res.data) b64Parts.push(res.data);
        offset = res.next_offset ?? offset;
        if (res.eof || !res.data) break;
      }
      const kevBuf = Buffer.from(b64Parts.join(''), 'base64');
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
  }

  stopQconnPolling() {
    if (this.qconnTimer) {
      clearInterval(this.qconnTimer);
      this.qconnTimer = null;
    }
  }

  shutdown() {
    this.stopQconnPolling();
    this.guardian.close();
    if (this.sshProc && !this.sshProc.killed) {
      this.sshProc.kill('SIGTERM');
    }
    if (this.child && !this.child.killed) {
      this.child.kill('SIGTERM');
    }
    this.ready = false;
  }
}
