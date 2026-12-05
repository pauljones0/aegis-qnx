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

/**
 * Lightweight QNX 8.0 `qconn` target protocol client (`host:8000` default).
 * Allows inspecting any stock QNX 8.0 target running `qconn` (sysinfo, pids, services)
 * without installing custom Aegis binaries.
 */
export class QconnClient {
  constructor(host, port = 8000) {
    this.host = host;
    this.port = port;
  }

  async inspectTarget(timeoutMs = 4500) {
    return await new Promise((resolve, reject) => {
      const sock = net.createConnection({ host: this.host, port: this.port });
      let buf = '';
      let phase = 'banner';
      let banner = '';
      let servicesText = '';
      let sysinfoText = '';

      const done = (err) => {
        clearTimeout(timer);
        sock.destroy();
        if (err) reject(err);
        else resolve({ banner: banner.trim(), services: servicesText.trim(), sysinfo: sysinfoText.trim() });
      };

      const timer = setTimeout(() => done(new Error(`qconn timeout connecting to ${this.host}:${this.port}`)), timeoutMs);

      sock.on('error', (err) => done(err));
      sock.on('data', (chunk) => {
        buf += chunk.toString('utf8');
        if (phase === 'banner' && buf.includes('\n')) {
          const idx = buf.indexOf('\n');
          banner = buf.slice(0, idx);
          buf = buf.slice(idx + 1);
          if (!banner.includes('QCONN')) {
            done(new Error(`Unexpected banner from ${this.host}:${this.port}: ${banner.slice(0, 80)}`));
            return;
          }
          phase = 'services';
          sock.write('services\r\n');
          setTimeout(() => {
            if (phase === 'services') {
              servicesText = buf;
              buf = '';
              phase = 'use_sysinfo';
              sock.write('service sysinfo\r\n');
              setTimeout(() => {
                sock.write('get sysinfo\r\n');
                setTimeout(() => {
                  sysinfoText = buf;
                  done(null);
                }, 350);
              }, 200);
            }
          }, 200);
        }
      });
    });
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
      const info = await qc.inspectTarget(5000);
      this.mode = 'qconn';
      this.host = host;
      this.port = port;
      this.ready = false;
      this.targetMeta = {
        protocol: 'qconn',
        banner: info.banner,
        services: info.services,
        sysinfo: info.sysinfo.slice(0, 2000),
      };
      return this.status();
    }

    if (mode === 'ssh_tracelogger') {
      const port = Number(cfg?.port ?? 22);
      const targetSpec = user ? `${user}@${host}` : host;
      // Validate SSH target reachability and collect pidin + uname + tracelogger capability
      const probeOut = await new Promise((resolve, reject) => {
        const proc = spawn('ssh', [
          '-o', 'BatchMode=yes',
          '-o', 'ConnectTimeout=5',
          '-p', String(port),
          targetSpec,
          'uname -a && pidin -f antWp | head -n 30 && slog2info | tail -n 20',
        ], { stdio: ['ignore', 'pipe', 'pipe'] });
        let out = '';
        let err = '';
        proc.stdout.on('data', (c) => { out += c.toString('utf8'); });
        proc.stderr.on('data', (c) => { err += c.toString('utf8'); });
        proc.on('exit', (code) => {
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
      const targetSpec = this.user ? `${this.user}@${this.host}` : this.host;
      const chunks = [];
      const kevBuf = await new Promise((resolve, reject) => {
        const cmd = `tracelogger -a -F 2 -k 4 -b 16 -n 8 -f /dev/shmem/aegis_remote.kev && openssl base64 -in /dev/shmem/aegis_remote.kev && rm -f /dev/shmem/aegis_remote.kev`;
        const proc = spawn('ssh', [
          '-o', 'BatchMode=yes',
          '-o', 'ConnectTimeout=5',
          '-p', String(this.port || 22),
          targetSpec,
          cmd,
        ], { stdio: ['ignore', 'pipe', 'pipe'] });
        let err = '';
        proc.stdout.on('data', (c) => chunks.push(c));
        proc.stderr.on('data', (c) => { err += c.toString('utf8'); });
        proc.on('exit', (code) => {
          if (code !== 0) reject(new Error(err.trim() || `Remote tracelogger failed (code=${code})`));
          else {
            const b64 = Buffer.concat(chunks).toString('ascii').replace(/[^A-Za-z0-9+/=]/g, '');
            resolve(Buffer.from(b64, 'base64'));
          }
        });
      });
      return parseKev(kevBuf, { sourceFile: `${targetSpec}:/dev/shmem/aegis_remote.kev` });
    }

    if (this.guardian.isConnected) {
      await this.guardian.request({ type: 'trace_start', seconds }, (m) => m.ack === 'trace_start', 6000);
      await new Promise((r) => setTimeout(r, Math.max(400, Math.min(3500, seconds * 1000))));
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
      return parseKev(kevBuf, { sourceFile: 'live-qnx:/dev/shmem/aegis_live.kev' });
    }

    throw new Error('Live trace pull requires an active QNX QEMU, tcp_guardian, or ssh_tracelogger target');
  }

  shutdown() {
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
