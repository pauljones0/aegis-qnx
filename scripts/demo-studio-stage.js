/*
 * AegisQNX demo studio stage, injected into the real cockpit page by scripts/build-demo-video.mjs.
 *
 * It turns a scene spec (events on a scene-relative clock) into one deterministic frame per
 * render(t) call: a spring camera that frames real UI elements, an oversized macOS pointer with
 * press/ripple, kinetic metric badges, a chapter kicker, eased scrolls, and the
 * cut-the-curve seam on the opaque automotive canvas. Clicks fire real DOM events on the app.
 */
(() => {
  const W = 1920;
  const H = 1080;
  const CX = W / 2;
  const CY = H / 2;
  const BEZEL = 88;
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const lerp = (a, b, k) => a + (b - a) * k;
  const EASE = {
    linear: (k) => k,
    p2in: (k) => k * k,
    p2out: (k) => 1 - (1 - k) * (1 - k),
    p3out: (k) => 1 - (1 - k) ** 3,
    p4in: (k) => k ** 4,
    p4out: (k) => 1 - (1 - k) ** 4,
    p3io: (k) => (k < 0.5 ? 4 * k * k * k : 1 - (-2 * k + 2) ** 3 / 2),
    expoOut: (k) => (k >= 1 ? 1 : 1 - 2 ** (-10 * k)),
  };

  class Spring {
    constructor(v, omega = 6.2, zeta = 0.92) {
      this.x = v;
      this.v = 0;
      this.target = v;
      this.omega = omega;
      this.zeta = zeta;
    }
    snap(v) {
      this.x = v;
      this.v = 0;
      this.target = v;
    }
    step(dt) {
      const n = 6;
      const h = dt / n;
      for (let i = 0; i < n; i += 1) {
        const a = -2 * this.zeta * this.omega * this.v - this.omega * this.omega * (this.x - this.target);
        this.v += a * h;
        this.x += this.v * h;
      }
    }
  }

  const CURSOR_SVG = `
    <svg viewBox="0 0 32 32" width="100%" height="100%" xmlns="http://www.w3.org/2000/svg" aria-hidden="true">
      <path d="M7 3.6 L7 26.4 L12.4 21.3 L16.1 29.6 L20.2 27.8 L16.6 19.7 L24.2 19.7 Z"
        fill="#ffffff" stroke="#0b0f14" stroke-width="1.7" stroke-linejoin="round"/>
    </svg>`;
  const CURSOR_PX = 104;
  // Arrow tip (7, 3.6) in the 32-unit viewBox.
  const TIP_X = (7 / 32) * CURSOR_PX;
  const TIP_Y = (3.6 / 32) * CURSOR_PX;

  const CSS = `
    html { background: #04070c !important; }
    html::before {
      content: ''; position: fixed; inset: 0; z-index: -1; pointer-events: none;
      background:
        radial-gradient(1200px 700px at 50% 42%, rgba(38, 92, 112, 0.30), rgba(4, 7, 12, 0) 70%),
        radial-gradient(900px 500px at 82% 110%, rgba(255, 120, 64, 0.10), rgba(4, 7, 12, 0) 70%),
        linear-gradient(180deg, #07111b 0%, #04070c 100%);
    }
    html, body { overflow: hidden !important; }
    .split-stage.studio-road { height: 76% !important; }
    [data-studio-subject] {
      transform-origin: 0 0 !important;
      border-radius: 18px !important;
      overflow: hidden !important;
      box-shadow: 0 50px 140px rgba(0, 0, 0, 0.62), 0 0 0 1px rgba(160, 220, 230, 0.14) !important;
      backface-visibility: hidden;
    }
    #studio-ov { position: fixed; inset: 0; z-index: 2147483600; pointer-events: none; overflow: hidden;
      font-family: Inter, 'Segoe UI', system-ui, -apple-system, sans-serif; -webkit-font-smoothing: antialiased; }
    #studio-ov .st-layer { position: absolute; inset: 0; }
    #studio-ov .st-cursor { position: absolute; left: 0; top: 0; width: ${CURSOR_PX}px; height: ${CURSOR_PX}px;
      filter: drop-shadow(0 6px 10px rgba(0,0,0,.38)) drop-shadow(0 1px 1px rgba(0,0,0,.5));
      transform-origin: ${TIP_X}px ${TIP_Y}px; }
    #studio-ov .st-ripple { position: absolute; width: 20px; height: 20px; margin: -10px 0 0 -10px; border-radius: 50%;
      border: 4px solid rgba(255,255,255,.95); box-shadow: 0 0 0 2px rgba(10,20,30,.35), 0 0 24px rgba(116,235,216,.7); }
    #studio-ov .st-badge { position: relative; display: flex; align-items: center; gap: 14px;
      padding: 8px 17px; border-radius: 9px; background: rgba(7, 13, 21, 0.92);
      border: 1px solid rgba(255,255,255,.14); white-space: nowrap; }
    #studio-ov .st-badge::before { content: ''; position: absolute; left: 0; top: 12px; bottom: 12px; width: 4px; border-radius: 4px; background: var(--tone); }
    #studio-ov .st-badge .v { font: 800 32px/1 'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace; letter-spacing: -0.02em; color: var(--tone); }
    #studio-ov .st-badge .l { font: 600 19px/1.2 Inter, system-ui, sans-serif; color: #e6eef7; letter-spacing: 0.01em; }
    #studio-ov .st-rail { position: absolute; inset: 0 50px auto auto; height: ${BEZEL}px;
      display: flex; align-items: center; justify-content: flex-end; gap: 24px; }
    #studio-ov .st-kicker { position: absolute; left: 48px; top: 22px; display: flex; align-items: center; gap: 12px;
      padding: 9px 16px 9px 12px; border-radius: 999px; background: rgba(5, 10, 17, 0.88); border: 1px solid rgba(117, 241, 219, .32);
      font: 700 15px/1 'JetBrains Mono', ui-monospace, monospace; letter-spacing: .16em; color: #dff9f3; }
    #studio-ov .st-kicker b { color: #04070c; background: #75f1db; border-radius: 999px; padding: 4px 8px; letter-spacing: .06em; }
    #studio-ov .st-lower { position: absolute; left: 48px; top: 15px; padding: 8px 20px; border-radius: 14px;
      background: rgba(5, 10, 17, 0.9); border: 1px solid rgba(255,255,255,.12); color: #f4f8fc;
      font: 750 38px/1.1 Inter, system-ui, sans-serif; letter-spacing: -0.02em; box-shadow: 0 18px 50px rgba(0,0,0,.45); }
    #studio-ov .st-lower em { font-style: normal; color: var(--tone, #75f1db); }
  `;

  const TONES = { ok: '#3ee6c4', crit: '#ff5f57', warn: '#ffb547', info: '#8fc7ff' };

  class Stage {
    constructor(spec) {
      this.spec = spec;
      this.bezel = spec.subject === '#card' ? 0 : BEZEL;
      this.events = [...spec.events].sort((a, b) => a.t - b.t || (a.order ?? 0) - (b.order ?? 0));
      this.fired = 0;
      this.lastT = null;
      this.log = [];
      this.subject = document.querySelector(spec.subject || '#root') || document.body;
      this.subject.setAttribute('data-studio-subject', '');
      if (this.subject !== document.body) document.body.style.setProperty('background', 'transparent', 'important');
      if (spec.subjectStyle) Object.assign(this.subject.style, spec.subjectStyle);
      const style = document.createElement('style');
      style.id = 'studio-css';
      style.textContent = CSS;
      document.head.appendChild(style);
      this.ov = document.createElement('div');
      this.ov.id = 'studio-ov';
      this.ov.innerHTML = '<div class="st-layer st-ui"></div><div class="st-layer st-fx"></div>';
      document.documentElement.appendChild(this.ov);
      this.ui = this.ov.querySelector('.st-ui');
      this.rail = document.createElement('div');
      this.rail.className = 'st-rail';
      this.ui.appendChild(this.rail);
      this.fx = this.ov.querySelector('.st-fx');
      this.cursorEl = document.createElement('div');
      this.cursorEl.className = 'st-cursor';
      this.cursorEl.innerHTML = CURSOR_SVG;
      this.cursorEl.style.display = 'none';
      this.fx.appendChild(this.cursorEl);

      const hEl = this.bezel ? this.subject.querySelector('.top-header') : null;
      this.headerH = hEl ? Math.ceil(hEl.getBoundingClientRect().bottom - this.subject.getBoundingClientRect().top) : 0;

      const cam = spec.camStart || { S: 0.9 };
      const start = this.resolveCam(cam);
      this.S = new Spring(start.S, 5.6, 0.95);
      this.fx_ = new Spring(start.fx, 5.6, 0.95);
      this.fy_ = new Spring(start.fy, 5.6, 0.95);
      this.wantPinTop = start.pinTop;
      this.lockTop = start.pinTop;
      this.wantPinBottom = start.pinBottom;
      this.lockBottom = start.pinBottom;
      this.wantPinLeft = start.pinLeft;
      this.wantPinRight = start.pinRight;
      this.driftBase = start.S;
      this.drift = cam.drift ?? 0.012;
      this.driftAcc = 0;
      this.cursor = { on: false, x: W * 0.5, y: H + 160, scale: 1, tween: null, press: null };
      this.ripples = [];
      this.badges = new Map();
      this.kicker = null;
      this.lower = null;
      this.scrolls = [];
      this.seam = { dx: spec.seamIn ? 230 : 0, op: spec.seamIn ? 0.35 : 1, blur: spec.seamIn ? 10 : 0 };
      this.seamOutAt = null;
      this.applyCamera();
    }

    // ---------- geometry ----------
    currentXform() {
      if (!this.S) return { S: 1, tx: 0, ty: 0 };
      const S = this.S.x;
      const f = this.clampFocus(S, this.fx_.x, this.fy_.x);
      const scale = S * (H - this.bezel) / H;
      return { S: scale, tx: CX - f.x * scale, ty: CY + this.bezel / 2 - f.y * scale };
    }
    clampFocus(S, fx, fy) {
      const lox = CX / S;
      const hix = W - CX / S;
      const loy = CY / S;
      const hiy = H - CY / S;
      return {
        x: lox > hix ? CX : clamp(fx, lox, hix),
        y: loy > hiy ? CY : clamp(fy, loy, hiy),
      };
    }
    toScreen(p) {
      const { S, tx, ty } = this.currentXform();
      return { x: tx + p.x * S + this.seam.dx, y: ty + p.y * S };
    }
    element(target) {
      if (!target) return null;
      if (typeof target === 'string') return document.querySelector(target);
      if (target.sel) {
        const list = [...document.querySelectorAll(target.sel)];
        if (target.text) {
          const want = Array.isArray(target.text) ? target.text : [target.text];
          return list.find((el) => want.every((w) => el.textContent.includes(w))) || null;
        }
        return list[target.index ?? 0] || null;
      }
      return null;
    }
    /** Rect of a target in untransformed app coordinates. */
    appRect(target) {
      if (target && typeof target === 'object' && 'x' in target && !target.sel) {
        return { x: target.x, y: target.y, w: target.w ?? 0, h: target.h ?? 0 };
      }
      const el = this.element(target);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      if (r.width <= 0 && r.height <= 0) return null;
      const { S, tx, ty } = this.currentXform();
      const ox = tx + (this.seam ? this.seam.dx : 0);
      return { x: (r.left - ox) / S, y: (r.top - ty) / S, w: r.width / S, h: r.height / S };
    }
    appPoint(target, ax = 0.5, ay = 0.5) {
      const r = this.appRect(target);
      if (!r) return null;
      const t = typeof target === 'object' ? target : {};
      return { x: r.x + r.w * (t.ax ?? ax) + (t.dx ?? 0), y: r.y + r.h * (t.ay ?? ay) + (t.dy ?? 0) };
    }
    resolveCam(c) {
      let S = c.S ?? 1;
      let fx = c.fx ?? CX;
      let fy = c.fy ?? CY;
      if (c.target) {
        const r = this.appRect(c.target);
        if (r) {
          fx = r.x + r.w * (c.ax ?? 0.5) + (c.dx ?? 0);
          fy = r.y + r.h * (c.ay ?? 0.5) + (c.dy ?? 0);
          if (c.fit) S = Math.min((W * c.fit) / Math.max(1, r.w), (H * c.fit) / Math.max(1, r.h));
        } else {
          this.log.push(`cam target missing ${JSON.stringify(c.target)}`);
        }
      }
      S = clamp(S, c.minS ?? 0.9, c.maxS ?? 1.85);
      let f = this.clampFocus(S, fx, fy);
      let pinTop = false;
      if (this.headerH > 0) {
        if (S <= 1.001) {
          pinTop = true;
        } else {
          const loy = CY / S;
          const hiy = H - loy;
          const topCrop = f.y - loy;
          if (topCrop <= 0.5) {
            f = { x: f.x, y: loy };
            pinTop = true;
          } else if (topCrop < this.headerH + 2) {
            if (topCrop <= this.headerH * 0.65 || loy + this.headerH + 2 > hiy) {
              f = { x: f.x, y: loy };
              pinTop = true;
            } else {
              f = { x: f.x, y: loy + this.headerH + 2 };
            }
          }
        }
      }
      const pinBottom = !pinTop && S > 1.001 && f.y >= (H - CY / S) - 0.5;
      const pinLeft = S > 1.001 && f.x <= (CX / S) + 0.5;
      const pinRight = !pinLeft && S > 1.001 && f.x >= (W - CX / S) - 0.5;
      return { S, fx: f.x, fy: f.y, pinTop, pinBottom, pinLeft, pinRight };
    }

    // ---------- events ----------
    fire(ev) {
      switch (ev.type) {
        case 'cam': {
          const c = this.resolveCam(ev);
          this.S.target = c.S;
          this.fx_.target = c.fx;
          this.fy_.target = c.fy;
          for (const s of [this.S, this.fx_, this.fy_]) {
            s.omega = ev.omega ?? 5.6;
            s.zeta = ev.zeta ?? 0.95;
          }
          this.wantPinTop = c.pinTop;
          if (!c.pinTop) {
            this.lockTop = false;
          } else {
            const curF = this.clampFocus(this.S.x, this.fx_.x, this.fy_.x);
            const curTopCrop = this.S.x > 1 ? Math.max(0, curF.y - CY / this.S.x) : 0;
            this.lockTop = this.lockTop || curTopCrop <= 1.5;
          }
          this.wantPinBottom = c.pinBottom;
          if (!c.pinBottom) {
            this.lockBottom = false;
          } else {
            const curF = this.clampFocus(this.S.x, this.fx_.x, this.fy_.x);
            const curBottomCrop = this.S.x > 1 ? Math.max(0, (H - CY / this.S.x) - curF.y) : 0;
            this.lockBottom = this.lockBottom || curBottomCrop <= 1.5;
          }
          this.wantPinLeft = c.pinLeft;
          this.wantPinRight = c.pinRight;
          this.driftBase = c.S;
          this.drift = ev.drift ?? 0.012;
          this.driftAcc = 0;
          break;
        }
        case 'cursorIn': {
          const from = ev.from || 'bottom';
          const to = this.appPoint(ev.to);
          const start = from === 'right' ? { x: W + 140, y: (ev.fromY ?? 0.6) * H }
            : from === 'left' ? { x: -140, y: (ev.fromY ?? 0.6) * H }
              : from === 'top' ? { x: (ev.fromX ?? (to ? this.toScreen(to).x / W : 0.56)) * W, y: -150 }
                : { x: (ev.fromX ?? 0.56) * W, y: H + 150 };
          this.cursor.on = true;
          this.cursor.x = start.x;
          this.cursor.y = start.y;
          this.cursor.tween = { t0: ev.t, dur: ev.dur ?? 0.85, from: start, to, lastKnown: to, target: ev.to, ease: 'p3out', arc: ev.arc ?? 0.1 };
          if (!to) this.log.push(`cursorIn target missing ${JSON.stringify(ev.to)}`);
          break;
        }
        case 'move': {
          const to = this.appPoint(ev.to);
          if (!to) this.log.push(`move target missing ${JSON.stringify(ev.to)}`);
          this.cursor.tween = { t0: ev.t, dur: ev.dur ?? 0.7, from: { x: this.cursor.x, y: this.cursor.y }, to, lastKnown: to, target: ev.to, ease: ev.ease || 'p3io', arc: ev.arc ?? 0.08 };
          break;
        }
        case 'cursorOut': {
          const dir = ev.dir || 'bottom';
          const to = dir === 'left' ? { x: -220, y: this.cursor.y + 120 }
            : dir === 'right' ? { x: W + 220, y: this.cursor.y + 80 }
              : dir === 'top' ? { x: this.cursor.x, y: -180 }
                : { x: this.cursor.x + 60, y: H + 220 };
          this.cursor.tween = { t0: ev.t, dur: ev.dur ?? 0.55, from: { x: this.cursor.x, y: this.cursor.y }, screenTo: to, ease: 'p2in', arc: 0.05, exit: true };
          break;
        }
        case 'click': {
          this.cursor.press = { t0: ev.t };
          this.ripples.push({ t0: ev.t, dur: ev.rippleDur ?? 0.5, x: this.cursor.x, y: this.cursor.y, el: null });
          const el = this.element(ev.target);
          if (ev.target && !el) this.log.push(`click target missing ${JSON.stringify(ev.target)}`);
          if (el && ev.action !== 'none') {
            const opts = { bubbles: true, cancelable: true, view: window, button: 0 };
            el.dispatchEvent(new PointerEvent('pointerdown', opts));
            el.dispatchEvent(new MouseEvent('mousedown', opts));
            el.dispatchEvent(new PointerEvent('pointerup', opts));
            el.dispatchEvent(new MouseEvent('mouseup', opts));
            el.click();
          }
          if (ev.js) this.run(ev.js);
          break;
        }
        case 'scroll': {
          const scroller = typeof ev.scroller === 'string' ? document.querySelector(ev.scroller) : (ev.scroller ? this.element(ev.scroller) : document.scrollingElement);
          if (!scroller) { this.log.push(`scroll container missing ${ev.scroller}`); break; }
          let to = ev.y ?? 0;
          if (ev.to) {
            const el = this.element(ev.to);
            if (el) {
              const sr = scroller.getBoundingClientRect();
              const er = el.getBoundingClientRect();
              const { S } = this.currentXform();
              to = scroller.scrollTop + (er.top - sr.top) / S - (ev.offset ?? 0);
            } else this.log.push(`scroll target missing ${JSON.stringify(ev.to)}`);
          }
          this.scrolls.push({ scroller, t0: ev.t, dur: ev.dur ?? 0.9, from: scroller.scrollTop, to });
          break;
        }
        case 'js':
          this.run(ev.code);
          break;
        case 'badge': {
          const el = document.createElement('div');
          el.className = 'st-badge';
          el.style.setProperty('--tone', TONES[ev.tone] || ev.tone || TONES.ok);
          el.innerHTML = `${ev.value ? `<span class="v"></span>` : ''}${ev.label ? `<span class="l"></span>` : ''}`;
          if (ev.value) el.querySelector('.v').textContent = ev.value;
          if (ev.label) el.querySelector('.l').textContent = ev.label;
          el.style.visibility = 'hidden';
          this.rail.appendChild(el);
          const old = this.badges.get(ev.id);
          if (old) old.until = Math.min(old.until, ev.t);
          this.badges.set(ev.id ?? `b${ev.t}`, { ...ev, el, until: ev.until ?? 1e9 });
          break;
        }
        case 'unbadge': {
          const b = this.badges.get(ev.id);
          if (b) b.until = ev.t;
          break;
        }
        case 'kicker': {
          const hold = this.spec.kickerHold ?? 3.4;
          let prev = this.kicker;
          if (prev) {
            if (prev.prev) {
              prev.prev.el.remove();
              prev.prev.dismissed = true;
              prev.prev = null;
            }
            if (prev.dismissed || ev.t - prev.t0 >= hold + 0.3) {
              prev.el.remove();
              prev.dismissed = true;
              prev = null;
            } else {
              prev.out = ev.t;
              prev.startOp = Number.parseFloat(prev.el.style.opacity || '1') || 0;
              if (prev.startOp <= 0.01) {
                prev.el.remove();
                prev.dismissed = true;
                prev = null;
              }
            }
          }
          const el = document.createElement('div');
          el.className = 'st-kicker';
          el.style.opacity = '0';
          el.innerHTML = '<b></b><span></span>';
          el.querySelector('b').textContent = ev.num;
          el.querySelector('span').textContent = ev.text;
          this.ui.appendChild(el);
          this.kicker = { el, t0: ev.t, out: null, prev, dismissed: false };
          break;
        }
        case 'lower': {
          const el = document.createElement('div');
          el.className = 'st-lower';
          el.style.setProperty('--tone', TONES[ev.tone] || TONES.ok);
          el.innerHTML = ev.html;
          this.ui.appendChild(el);
          if (this.lower) this.lower.until = Math.min(this.lower.until, ev.t);
          this.lowerOld = this.lower;
          this.lower = { el, t0: ev.t, until: ev.until ?? 1e9 };
          break;
        }
        case 'seamOut':
          this.seamOutAt = ev.t;
          this.seamOutDur = ev.dur ?? 0.32;
          break;
        default:
          break;
      }
    }
    run(code) {
      try {
        (0, eval)(code);
      } catch (e) {
        this.log.push(`js error ${e.message}`);
      }
    }

    // ---------- per-frame ----------
    render(t) {
      const dt = this.lastT === null ? 0 : Math.max(0, t - this.lastT);
      this.lastT = t;
      while (this.fired < this.events.length && this.events[this.fired].t <= t + 1e-6) {
        this.fire(this.events[this.fired]);
        this.fired += 1;
      }
      if (dt > 0) {
        this.driftAcc += dt;
        if (this.driftBase) {
          this.S.target = clamp(this.driftBase * (1 + this.drift * this.driftAcc), 0.9, 2.6);
          if (this.wantPinTop) {
            this.fy_.target = this.S.target > 1 ? CY / this.S.target : CY;
          } else if (this.wantPinBottom) {
            this.fy_.target = this.S.target > 1 ? H - CY / this.S.target : CY;
          }
          if (this.wantPinLeft) {
            this.fx_.target = this.S.target > 1 ? CX / this.S.target : CX;
          } else if (this.wantPinRight) {
            this.fx_.target = this.S.target > 1 ? W - CX / this.S.target : CX;
          }
        }
        this.S.step(dt);
        this.fx_.step(dt);
        this.fy_.step(dt);
        if (this.lockTop) {
          this.fy_.snap(this.S.x > 1 ? CY / this.S.x : CY);
        } else if (this.wantPinTop) {
          const curF = this.clampFocus(this.S.x, this.fx_.x, this.fy_.x);
          const curTopCrop = this.S.x > 1 ? Math.max(0, curF.y - CY / this.S.x) : 0;
          if (curTopCrop <= 1.0 && Math.abs(this.fy_.v) < 60) {
            this.lockTop = true;
            this.fy_.snap(this.S.x > 1 ? CY / this.S.x : CY);
          }
        } else if (this.lockBottom) {
          this.fy_.snap(this.S.x > 1 ? H - CY / this.S.x : CY);
        } else if (this.wantPinBottom) {
          const curF = this.clampFocus(this.S.x, this.fx_.x, this.fy_.x);
          const curBottomCrop = this.S.x > 1 ? Math.max(0, (H - CY / this.S.x) - curF.y) : 0;
          if (curBottomCrop <= 1.0 && Math.abs(this.fy_.v) < 60) {
            this.lockBottom = true;
            this.fy_.snap(this.S.x > 1 ? H - CY / this.S.x : CY);
          }
        }
      }
      this.updateSeam(t);
      this.applyCamera();
      this.updateScrolls(t);
      this.updateCursor(t);
      this.updateRipples(t);
      this.updateBadges(t);
      this.updateKicker(t);
      this.updateLower(t);
      if (typeof window.__studioScene === 'function') window.__studioScene(t, this);
      return this.log.splice(0);
    }
    updateSeam(t) {
      const sp = this.spec;
      if (sp.seamIn && t <= 0.42) {
        const k = clamp(t / 0.36, 0, 1);
        this.seam.dx = 230 * (1 - EASE.p4out(k));
        this.seam.op = lerp(0.35, 1, clamp(t / 0.2, 0, 1));
        this.seam.blur = 10 * (1 - EASE.p4out(k));
      } else {
        this.seam.dx = 0;
        this.seam.op = 1;
        this.seam.blur = 0;
      }
      if (this.seamOutAt !== null && t >= this.seamOutAt) {
        const k = clamp((t - this.seamOutAt) / this.seamOutDur, 0, 1);
        this.seam.dx = -230 * EASE.p4in(k);
        const fadeStart = this.seamOutDur * 0.3;
        this.seam.op = 1 - clamp((t - this.seamOutAt - fadeStart) / (this.seamOutDur - fadeStart - 0.02), 0, 1);
        this.seam.blur = 10 * EASE.p4in(k);
      }
    }
    applyCamera() {
      const { S, tx, ty } = this.currentXform();
      this.subject.style.transform = `translate(${(tx + this.seam.dx).toFixed(2)}px, ${ty.toFixed(2)}px) scale(${S.toFixed(5)})`;
      // Crop the camera inside its viewport, including during zooms and seams.
      if (this.bezel) this.subject.style.clipPath = `inset(${Math.max(0, (this.bezel - ty) / S)}px 0 0 round 6px)`;
      this.subject.style.opacity = String(this.seam.op);
      this.subject.style.filter = this.seam.blur > 0.05 ? `blur(${this.seam.blur.toFixed(2)}px)` : '';
      this.ui.style.transform = `translateX(${this.seam.dx.toFixed(2)}px)`;
      this.ui.style.opacity = String(this.seam.op);
    }
    updateScrolls(t) {
      for (const s of this.scrolls) {
        if (t < s.t0) continue;
        const k = clamp((t - s.t0) / s.dur, 0, 1);
        s.scroller.scrollTop = lerp(s.from, s.to, EASE.p3io(k));
      }
      this.scrolls = this.scrolls.filter((s) => t < s.t0 + s.dur + 0.1);
    }
    updateCursor(t) {
      const c = this.cursor;
      if (c.tween) {
        const tw = c.tween;
        const k = clamp((t - tw.t0) / tw.dur, 0, 1);
        const e = EASE[tw.ease](k);
        let to = tw.screenTo;
        if (!to) {
          const live = tw.target ? this.appPoint(tw.target) : null;
          if (live) tw.lastKnown = live;
          else if (!tw.lastKnown && tw.to) tw.lastKnown = tw.to;
          const p = live || tw.lastKnown || tw.to;
          to = p ? this.toScreen(p) : tw.from;
          to = { x: to.x - 0, y: to.y };
        }
        const mx = (tw.from.x + to.x) / 2;
        const my = (tw.from.y + to.y) / 2;
        const dx = to.x - tw.from.x;
        const dy = to.y - tw.from.y;
        const ctrl = { x: mx - dy * tw.arc, y: my + dx * tw.arc };
        const u = 1 - e;
        c.x = u * u * tw.from.x + 2 * u * e * ctrl.x + e * e * to.x;
        c.y = u * u * tw.from.y + 2 * u * e * ctrl.y + e * e * to.y;
        if (k >= 1) {
          if (tw.exit) c.on = false;
          c.tween = tw.exit ? null : { ...tw, hold: true };
          if (!tw.exit) {
            c.tween.t0 = -1e9;
            c.tween.from = { x: c.x, y: c.y };
          }
        }
      }
      let scale = 1;
      if (c.press) {
        const d = t - c.press.t0;
        if (d < 0.1) scale = lerp(1, 0.82, EASE.p2in(d / 0.1));
        else if (d < 0.34) scale = lerp(0.82, 1, EASE.p2out((d - 0.1) / 0.24));
        else c.press = null;
      }
      this.cursorEl.style.display = c.on ? 'block' : 'none';
      this.cursorEl.style.transform = `translate(${(c.x - TIP_X).toFixed(2)}px, ${(c.y - TIP_Y).toFixed(2)}px) scale(${scale.toFixed(4)})`;
    }
    updateRipples(t) {
      for (const r of this.ripples) {
        const d = t - r.t0;
        const dur = r.dur ?? 0.5;
        if (d >= dur) {
          r.el?.remove();
          continue;
        }
        if (!r.el) {
          r.el = document.createElement('div');
          r.el.className = 'st-ripple';
          this.fx.insertBefore(r.el, this.cursorEl);
        }
        const k = clamp(d / dur, 0, 1);
        const size = 1 + 5.2 * EASE.p3out(k);
        r.el.style.left = `${r.x}px`;
        r.el.style.top = `${r.y}px`;
        r.el.style.transform = `scale(${size.toFixed(3)})`;
        r.el.style.opacity = String((1 - k) * 0.95);
        r.el.style.borderWidth = `${(4 / size + 0.6).toFixed(2)}px`;
      }
      this.ripples = this.ripples.filter((r) => t - r.t0 < (r.dur ?? 0.5));
    }
    updateBadges(t) {
      for (const [id, b] of this.badges) {
        const el = b.el;
        const din = t - b.t;
        const dout = t - b.until;
        if (dout >= 0.22) {
          el.remove();
          this.badges.delete(id);
          continue;
        }
        let oy = 0;
        let op = 1;
        if (din < 0) { el.style.visibility = 'hidden'; continue; }
        if (din < 0.2) oy = -12 * (1 - EASE.p4out(din / 0.2));
        if (dout >= 0) { oy = -12 * EASE.p2in(dout / 0.22); op = 1 - dout / 0.22; }
        el.style.visibility = 'visible';
        el.style.opacity = String(op);
        el.style.transform = `translateY(${oy.toFixed(1)}px)`;
      }
    }
    updateKicker(t) {
      const k = this.kicker;
      if (!k) return;
      const d = t - k.t0;
      const prev = k.prev;
      if (prev) {
        if (prev.dismissed) {
          prev.el.remove();
          k.prev = null;
        } else {
          const dp = clamp(d / 0.26, 0, 1);
          const baseOp = prev.startOp ?? 1;
          prev.el.style.opacity = String(baseOp * (1 - Math.min(1, dp / 0.6)));
          prev.el.style.transform = `translateX(${(-60 * EASE.p4in(dp)).toFixed(1)}px)`;
          if (dp >= 1) {
            prev.el.remove();
            prev.dismissed = true;
            k.prev = null;
          }
        }
      }
      if (k.dismissed) return;
      const de = clamp((d - 0.12) / 0.32, 0, 1);
      const hold = this.spec.kickerHold ?? 3.4;
      if (d > hold) {
        const dx = clamp((d - hold) / 0.3, 0, 1);
        if (dx >= 1) {
          k.el.remove();
          k.dismissed = true;
          return;
        }
        k.el.style.opacity = String(1 - dx);
        k.el.style.transform = `translateX(${(-60 * EASE.p4in(dx)).toFixed(1)}px)`;
        return;
      }
      k.el.style.opacity = d >= 0.12 ? String(lerp(0.35, 1, clamp((d - 0.12) / 0.16, 0, 1))) : '0';
      k.el.style.transform = `translateX(${(60 * (1 - EASE.p4out(de))).toFixed(1)}px)`;
    }
    updateLower(t) {
      for (const lw of [this.lowerOld, this.lower]) {
        if (!lw) continue;
        const din = t - lw.t0;
        const dout = t - lw.until;
        if (din < 0) { lw.el.style.opacity = '0'; continue; }
        let oy = din < 0.22 ? -18 * (1 - EASE.p4out(din / 0.22)) : 0;
        let op = 1;
        if (dout >= 0) { oy = -18 * EASE.p2in(clamp(dout / 0.24, 0, 1)); op = 1 - clamp(dout / 0.24, 0, 1); }
        lw.el.style.opacity = String(op);
        lw.el.style.transform = `translateY(${oy.toFixed(1)}px)`;
        if (dout > 0.3) lw.el.remove();
      }
    }
  }

  window.__stageInstall = (spec) => {
    document.getElementById('studio-ov')?.remove();
    document.getElementById('studio-css')?.remove();
    window.__stage = new Stage(spec);
    return true;
  };
})();
