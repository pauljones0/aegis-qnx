#!/usr/bin/env node
/**
 * AegisQNX broadcast launch film.
 *
 * Voice first: every beat in assets/demo-beats.json is synthesized (edge-tts) or loaded from
 * AEGIS_VOICE_DIR, probed with ffprobe, and laid end to end on the 30 fps grid. Everything else is
 * derived from those measured durations: Chromium frame counts, cursor glides and clicks, spring
 * camera targets, seams, SFX cue times, the music ducking envelope, the WebVTT cues, chapters and
 * the teleprompter.
 *
 * The real cockpit (docs/ static build) runs in headless Chromium under a virtual clock and is
 * filmed one frame at a time, so the 3D EV, playback ticks and UI transitions are exactly 30 fps
 * no matter how long a screenshot takes. A stage overlay adds the camera, an oversized pointer,
 * kinetic metric badges and cut-the-curve seams on an opaque automotive canvas.
 *
 *   node scripts/build-demo-video.mjs                 full build (voice → film → audio → mux → GIF → thumbnail)
 *   AEGIS_VOICE_DIR=/takes node scripts/…             studio narration (beat-01.mp3 … beat-NN.mp3)
 *   node scripts/build-demo-video.mjs --skip-capture  reuse .run/studio/video.mp4 + cues, re-mix and re-mux
 *   node scripts/build-demo-video.mjs --scene=policy  film one scene to .run/studio/scene-policy.mp4 (preview)
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  captureJpeg, delay, installVirtualClock, launchChromium, navigate, startStaticServer,
} from './demo-studio-cdp.mjs';
import { buildTimeline, prepareVoice } from './demo-studio-voice.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');
const DOCS = path.join(ROOT, 'docs');
const ASSETS = path.join(ROOT, 'assets');
const RUN = path.join(ROOT, '.run', 'studio');
const FFMPEG = '/usr/bin/ffmpeg';
const FFPROBE = '/usr/bin/ffprobe';
const FPS = 30;
const BEATS_PATH = path.join(ASSETS, 'demo-beats.json');
const STAGE_SRC = fs.readFileSync(path.join(__dirname, 'demo-studio-stage.js'), 'utf8');

const cli = process.argv.slice(2);
const SKIP_CAPTURE = cli.includes('--skip-capture');
const ONLY_SCENE = cli.find((a) => a.startsWith('--scene='))?.split('=')[1];

// --------------------------------------------------------------------------------------------
// Scenes: which real cockpit URL each group of beats films.
// --------------------------------------------------------------------------------------------
const app = (params) => `/index.html?${new URLSearchParams(params)}`;
const chaos = { scenario: 'chaos_storm', paused: '1' };
const tickReady = (tick) => `(document.querySelector('.timeline-tick')?.textContent || '').trim() === 'T${tick}'`;
const stageReady = `Boolean(window.__aegisModelsLoaded && document.querySelector('.split-canvas'))`;
const phase = (word) => `(document.querySelector('.phase-pill')?.textContent || '').includes('${word}')`;
const PLAY_TICK_SEC = 0.085; // highwaySession fault playback interval (85 ms per verified tick)

const SCENES = {
  storm: {
    url: app({ ...chaos, tick: '14', trace: '0' }),
    ready: `${stageReady} && ${tickReady(14)}`,
    camStart: { S: 0.92 },
    watch: [
      { id: 'impact', expr: phase('COLLIDED'), kind: 'thud', gainDb: -1 },
      { id: 'stop', expr: phase('SAFE STOP'), kind: 'chime', gainDb: -5 },
    ],
  },
  policy: {
    url: app({ ...chaos, tick: '32', traceView: 'policy', traceLayout: 'split' }),
    ready: `${stageReady} && document.querySelectorAll('[data-rule-id]').length >= 5`,
    camStart: { target: '.policy-rule-list', fit: 0.86, maxS: 1.75 },
    watch: [
      {
        id: 'policy-weakened-impact',
        expr: `(document.querySelector('.telemetry-rail.right .rail-badge')?.textContent || '').trim() === 'COLLIDED (POLICY WEAKENED)' && (document.querySelector('.telemetry-rail.right .rm-motor')?.textContent || '').includes('+350 N·m') && (document.querySelector('.telemetry-rail.right .rm-gap')?.textContent || '').trim() === '0.0m' && [...document.querySelectorAll('.xray-sandbox-card')].some((el) => el.textContent.includes('Hijacked +350'))`,
        kind: 'thud',
        gainDb: -3,
      },
      {
        id: 'policy-impact-speeds',
        expr: `(document.querySelector('.telemetry-rail.right .rail-badge')?.textContent || '').trim() === 'COLLIDED (POLICY WEAKENED)' && (document.querySelector('.policy-compare-table')?.textContent || '').includes('73 mph impact') && (document.querySelector('.policy-compare-table')?.textContent || '').includes('35 mph impact')`,
        kind: 'blip',
        gainDb: -8,
      },
    ],
  },
  xray: {
    url: app({ ...chaos, tick: '19', xray: '1', trace: '0' }),
    ready: `${stageReady} && ${tickReady(19)} && Boolean(document.querySelector('.xray-pane.right'))`,
    camStart: { S: 1.0 },
    watch: [{ id: 'stop', expr: phase('SAFE STOP'), kind: 'chime', gainDb: -7 }],
  },
  sched: {
    url: app({ ...chaos, tick: '7', traceView: 'sched', traceSource: 'fused', traceLayout: 'split' }),
    ready: `${stageReady} && ${tickReady(7)} && Boolean(document.querySelector('.sched-matrix')) && !document.querySelector('.ws-loading-bar') && document.querySelector('.trace-wb-body')?.getAttribute('aria-busy') !== 'true' && (document.querySelector('.ws-head-badge')?.textContent || '').includes('50,661')`,
    camStart: { S: 1.0 },
  },
  packets: {
    url: app({ ...chaos, tick: '22', traceSource: 'fused', traceLayout: 'full' }),
    ready: `${tickReady(22)} && document.querySelectorAll('tr.ws-pkt-row').length > 5 && !document.querySelector('.ws-loading-bar') && document.querySelector('.trace-wb-body')?.getAttribute('aria-busy') !== 'true' && (document.querySelector('.ws-head-badge')?.textContent || '').includes('50,661')`,
    camStart: { target: '.ws-head-tick', fit: 0.6, maxS: 1.75 },
  },
  forensics: {
    url: app({ ...chaos, tick: '75', traceSource: 'fused', traceLayout: 'full', traceView: 'copilot' }),
    ready: `${tickReady(75)} && document.querySelectorAll('.copilot-chain-item').length >= 1 && Boolean(document.querySelector('.discovery-generic-btn')) && !document.querySelector('.ws-loading-bar') && document.querySelector('.trace-wb-body')?.getAttribute('aria-busy') !== 'true' && (document.querySelector('.ws-head-badge')?.textContent || '').includes('50,661')`,
    camStart: { target: '.copilot-prompt-row', fit: 0.82, maxS: 1.6, dy: 40, drift: 0.014 },
    watch: [{ id: 'imported', expr: `(document.querySelector('.discovery-card .verified-badge')?.textContent || '') === 'IMPORTED TRACE'`, kind: 'chime', gainDb: -6 }],
  },
  proof: {
    url: app({ ...chaos, tick: '22', traceLayout: 'full', traceView: 'proof' }),
    ready: `${tickReady(22)} && document.querySelectorAll('.digest-row').length === 14 && document.querySelectorAll('.digest-row .verified-badge:not(.fail)').length === 14 && [...document.querySelectorAll('.card-kicker')].some((el) => el.textContent.includes('Real Guest Process Table (pidin -f antWp & secpol types)')) && [...document.querySelectorAll('.verified-badge')].some((el) => el.textContent.trim() === 'SECPOL IMMUTABLE') && Boolean(document.querySelector('.ability-lock-table'))`,
    prepare: `(() => {
      const s = document.createElement('style');
      s.id = 'studio-proof-compact';
      s.textContent = \`
        .ws-proof-grid { padding: 8px 14px !important; gap: 8px !important; }
        .ws-proof-col { gap: 8px !important; }
        .ws-proof-col > .evidence-card { padding: 8px 11px !important; }
        .ws-proof-grid .card-kicker { margin-bottom: 5px !important; }
        .ws-proof-grid .target-mode-row,
        .ws-proof-grid .target-form-row,
        .ws-proof-grid .target-export-row { margin-top: 5px !important; gap: 5px !important; }
        .ws-proof-grid .kev-dropzone { padding: 6px 10px !important; margin-top: 6px !important; }
        .ws-proof-grid .compliance-text { font-size: 11px !important; line-height: 1.32 !important; margin: 0 !important; }
        .ws-proof-grid .digest-row { padding: 3px 0 !important; font-size: 10.5px !important; line-height: 1.24 !important; }
        .ws-proof-grid .verified-badge { padding: 1px 7px !important; font-size: 9.5px !important; }
      \`;
      document.head.appendChild(s);
      const grid = document.querySelector('.ws-proof-grid');
      if (grid) grid.scrollTop = 0;
    })()`,
    kickerHold: 4.2,
    camStart: { S: 0.95, drift: 0.008 },
  },
  codelab: {
    url: '/codelab/index.html',
    subject: 'body',
    ready: `document.readyState === 'complete' && document.querySelectorAll('.nav-step').length === 6 && (document.querySelector('#step-2')?.textContent || '').includes('./scripts/build-qnx.sh --check-aarch64')`,
    prepare: `(() => {
      document.documentElement.style.setProperty('overflow', 'hidden', 'important');
      Object.assign(document.body.style, { position: 'fixed', inset: '0', height: '100vh' });
      document.body.style.setProperty('overflow-x', 'clip', 'important');
      document.body.style.setProperty('overflow-y', 'auto', 'important');
      document.body.scrollTop = 0;
    })()`,
    camStart: { S: 0.92 },
  },
  endcard: {
    url: '/__studio/endcard.html',
    subject: '#card',
    subjectStyle: { boxShadow: 'none', borderRadius: '0', background: 'transparent' },
    ready: `document.getElementById('shot').naturalWidth > 0`,
    camStart: { S: 1.0, drift: 0.008 },
  },
};

// --------------------------------------------------------------------------------------------
// Shots: per-beat choreography. Times come only from the beat's measured voice window.
//   b.at(f)  = voice start + f × voice duration      b.sec(s) = beat start + s
//   b.end(s) = beat end − s
// --------------------------------------------------------------------------------------------
const playBtn = 'button[aria-label="Play simulation"]';
const SHOTS = {
  hook(b) {
    const playT = b.sec(1.05);
    b.cursorIn(b.sec(0.28), playBtn, { dur: 0.7, from: 'right', fromY: 0.06 });
    b.click(playT, playBtn);
    b.cam(b.sec(0.2), { S: 0.95, drift: 0.01 });
    b.cursorOut(b.sec(1.55), { dir: 'bottom', dur: 0.6 });
    b.cam(b.sec(1.7), { S: 1.06, fx: 960, fy: 580, drift: 0.018, omega: 3.2 });
    const impact = playT + (56 - 14) * PLAY_TICK_SEC;
    const stop = playT + (75 - 14) * PLAY_TICK_SEC;
    b.badge(impact + 0.08, { id: 'crash', value: 'CRASHED', label: 'one shared program', tone: 'crit' });
    b.badge(stop + 0.45, { id: 'stop', value: '12.76 m', label: 'to spare · safe stop', tone: 'ok' });
    b.lower(Math.min(stop + 0.9, b.end(0.4)), { html: 'Same bug. <em>Two outcomes.</em>', until: b.end(0.05) });
    return { playT, thumbAt: Math.min(stop + 0.55, b.end(0.35)) };
  },
  'left-pane'(b) {
    b.unbadge(b.sec(0.1), 'crash');
    b.unbadge(b.sec(0.1), 'stop');
    b.cam(b.sec(0.05), { S: 1.32, fx: 470, fy: 640, whoosh: true, omega: 4.2 });
    b.cursorIn(b.at(0.42), { sel: '.telemetry-rail.left .rail-badge', ax: 1.02, ay: 0.92 }, { dur: 0.8, fromX: 0.3 });
    b.cam(b.at(0.45), { S: 1.42, fx: 470, fy: 820, omega: 3.6 });
    b.badge(b.at(0.72), { id: 'killed', value: '1 bug', label: 'took down the whole car', tone: 'crit' });
    b.cursorOut(b.end(0.75), { dir: 'bottom', dur: 0.5 });
  },
  rooms(b) {
    b.unbadge(b.sec(0.05), 'killed');
    b.cam(b.sec(0.05), { S: 1.0, whoosh: true, omega: 4.6 });
    const xray = { sel: 'button.pill-btn', text: 'X-Ray' };
    b.cursorIn(b.sec(0.1), xray, { from: 'right', fromY: 0.18, dur: 0.75 });
    b.click(b.sec(0.95), xray);
    b.cam(b.sec(1.35), { target: '.xray-qnx-wrap', fit: 0.97, maxS: 1.8, omega: 4.4 });
    const card = (i) => ({ sel: '.xray-sandbox-card', index: i });
    b.move(b.at(0.5), card(0), { dur: 0.5 });
    b.move(b.at(0.62), card(1), { dur: 0.32 });
    b.move(b.at(0.72), card(2), { dur: 0.3 });
    b.move(b.at(0.81), card(3), { dur: 0.3 });
    b.move(b.at(0.9), card(4), { dur: 0.3 });
    b.cursorOut(b.end(0.42), { dir: 'right', dur: 0.4 });
  },
  keys(b) {
    const rule = '[data-rule-id="deny_ivi_motor_write"]';
    b.cam(b.sec(0.05), { target: '.policy-rule-list', fit: 0.9, maxS: 1.8, drift: 0.01 });
    b.badge(b.at(0.32), { id: 'nokey', value: 'NO KEY', label: 'touchscreen → motor', tone: 'ok' });
    b.cursorIn(b.at(0.62), rule, { dur: 0.85, fromX: 0.4 });
  },
  diff(b) {
    const rule = '[data-rule-id="deny_ivi_motor_write"]';
    b.click(b.sec(0.12), rule);
    b.cam(b.sec(0.12), { S: 1.0, drift: 0, whoosh: true, omega: 8.2, zeta: 0.98 });
    b.unbadge(b.sec(0.15), 'nokey');
    b.move(b.sec(0.24), '.policy-run-btn', { dur: 0.65 });
    b.badge(b.at(0.3), { id: 'diff', value: '+1 line', label: 'the touchscreen now holds the motor key', tone: 'warn' });
    b.click(b.at(0.58), '.policy-run-btn');
    b.unbadge(b.at(0.58), 'diff');
    const road = b.at(0.58) + 0.32;
    b.cursorOut(road, { dir: 'left', dur: 0.38 });
    b.cam(road, { S: 1, drift: 0, whoosh: true, omega: 6.4 });
    b.js(road, `document.querySelector('.split-stage').classList.add('studio-road')`);
  },
  outcome(b) {
    // Hold the hardened collision snap, QNX shockwave/shake and compromised X-Ray before reading the table.
    b.badge(b.at(0.30), { id: 'hijacked', value: 'Hijacked +350', label: 'N·m · motor key accepted', tone: 'crit' });
    b.unbadge(b.at(0.58), 'hijacked');
    b.js(b.at(0.54), `document.querySelector('.split-stage').classList.remove('studio-road')`);
    b.cam(b.at(0.56), { target: '.policy-compare-card', fit: 0.9, maxS: 1.38, whoosh: true, omega: 4.0 });
    b.badge(b.at(0.50), { id: 'qnx35', value: '35 mph', label: 'QNX lane · policy weakened', tone: 'warn' });
    b.badge(b.at(0.76), { id: 'mono73', value: '73 mph', label: 'single-program car', tone: 'crit' });
  },
  restore(b) {
    const restore = '.policy-actions button[title^="Restore the shipped"]';
    b.cursorIn(b.sec(0.0), restore, { dur: 0.7, fromX: 0.3 });
    b.click(b.at(0.14), restore);
    b.unbadge(b.at(0.16), 'qnx35');
    b.unbadge(b.at(0.16), 'mono73');
    b.cam(b.at(0.3), { target: { sel: '.policy-compare-table tr', text: 'Motor' }, fit: 0.9, maxS: 1.45, omega: 4.2 });
    b.badge(b.at(0.62), { id: 'denied', value: 'DENIED', label: 'the motor refuses the order', tone: 'ok', blip: false });
    b.sfx('chime', b.at(0.64), -8);
    b.cursorOut(b.at(0.14) + 0.45, { dir: 'right', dur: 0.45 });
  },
  storm(b) {
    b.cursorIn(b.sec(0.1), playBtn, { dur: 0.75, fromX: 0.3 });
    b.click(b.sec(0.9), playBtn);
    b.cursorOut(b.sec(1.25), { dir: 'bottom', dur: 0.55 });
    // Frame the complete five-card row. A slow push leaves room at both ends.
    b.cam(b.sec(1.05), { target: '.xray-qnx-wrap', fit: 0.78, maxS: 1.62, drift: 0.009, whoosh: true, omega: 4.6 });
  },
  lifeguards(b) {
    b.cam(b.sec(0.05), { S: 1.25, fx: 1440, fy: 640, whoosh: true, omega: 3.8 });
    b.cam(b.at(0.34), { target: '.telemetry-rail.right', fit: 0.96, maxS: 1.9, omega: 3.6 });
    b.badge(b.at(0.3), { id: 'aeb', value: 'AEB 100%', label: 'brakes clamped', tone: 'ok' });
    b.badge(b.at(0.48), { id: 'cut', value: '0 N·m', label: 'motor cut', tone: 'warn' });
    b.unbadge(b.at(0.7), 'aeb');
    b.unbadge(b.at(0.7), 'cut');
    b.cursorIn(b.at(0.62), '.rail-ecus', { dur: 0.7, fromX: 0.8 });
    b.badge(b.at(0.8), { id: 'restart', value: '2 restarts', label: 'LiDAR + planner back online', tone: 'ok' });
    b.cursorOut(b.end(0.42), { dir: 'right', dur: 0.4 });
  },
  budget(b) {
    const ivi = { sel: '.sched-label-row', text: 'aegis-infotainment' };
    b.cursorIn(b.sec(0.1), playBtn, { dur: 0.75, fromX: 0.3 });
    b.click(b.sec(0.9), playBtn);
    b.cursorOut(b.sec(1.3), { dir: 'bottom', dur: 0.55 });
    b.cam(b.sec(1.0), { target: '.sched-matrix-card', fit: 0.98, maxS: 1.3, whoosh: true, omega: 4.0 });
    b.cam(b.at(0.42), { target: ivi, S: 1.5, dx: 300, omega: 3.4 });
    b.badge(b.at(0.55), { id: 'demote', value: '10 → 2', label: 'budget spent: back of the line', tone: 'warn' });
    b.badge(b.at(0.86), { id: 'refill', value: '2 → 10', label: 'budget refilled', tone: 'ok' });
  },
  receipts(b) {
    const pill = { sel: '.ws-qchip', text: 'EPERM / ESRCH' };
    b.cam(b.sec(0.05), { target: '.ws-head-tick', fit: 0.6, maxS: 1.75, drift: 0.01 });
    b.badge(b.at(0.48), { id: 'events', value: '118,415', label: 'kernel events · one run', tone: 'info' });
    b.cam(b.at(0.62), { target: '.ws-filter-bar', fit: 0.98, maxS: 1.3, ay: 2.4, whoosh: true, omega: 4.2 });
    b.cursorIn(b.at(0.58), pill, { dur: 0.7, fromX: 0.3 });
    b.unbadge(b.at(0.7), 'events');
    const filterTime = b.at(0.76);
    const typingSec = Math.max(0, Math.min(1.1, b.end(0.2) - filterTime));
    // The real quick-filter click applies the complete predicate. Reveal it at reading speed.
    b.click(filterTime, pill, { js: `document.querySelector('.ws-filter-input').animate(
      [{ clipPath: 'inset(0 100% 0 0)' }, { clipPath: 'inset(0 0% 0 0)' }],
      { duration: ${Math.round(typingSec * 1000)}, easing: 'steps(28, end)' })` });
  },
  refused(b) {
    const row = { sel: 'tr.ws-pkt-row', text: ['DCMD_AEGIS_SET_CMD', 'EPERM'] };
    const field = { sel: '.ws-field-row', text: 'brake_pct' };
    b.move(b.sec(0.05), row, { dur: 0.6 });
    b.click(b.at(0.14), row);
    b.cam(b.at(0.18), { target: row, fit: 0.98, maxS: 1.5, ay: 2.2, omega: 4.2 });
    b.badge(b.at(0.3), { id: 'refused', value: 'REFUSED', label: 'touchscreen forged “brakes = 0%”', tone: 'crit' });
    b.unbadge(b.at(0.56), 'refused');
    b.move(b.at(0.52), field, { dur: 0.6 });
    b.click(b.at(0.7), field);
    b.cam(b.at(0.72), { target: '.ws-bottom-split', fit: 0.96, minS: 1.0, maxS: 1.28, drift: 0.004, whoosh: true, omega: 4.4 });
    b.cursorOut(b.end(0.5), { dir: 'bottom', dur: 0.45 });
  },
  explain(b) {
    const ask = { sel: '.copilot-prompt-row button', text: 'Why did QNX stop safely' };
    const diagnose = { sel: '.copilot-ask-form button', text: 'Diagnose' };
    const cite = { sel: '.copilot-chain-item .ws-pkt-cite', text: '#14553' };
    b.cursorIn(b.sec(0.1), ask, { dur: 0.75, fromX: 0.25 });
    b.click(b.at(0.08), ask);
    b.move(b.at(0.12), diagnose, { dur: 0.45 });
    b.click(b.at(0.24), diagnose);
    b.cam(b.at(0.24) + 0.12, { target: '.copilot-timeline-card .card-head-row', S: 1.52, drift: 0.014, omega: 3.5 });
    b.cam(b.at(0.56), { target: { sel: '.copilot-chain-item', index: 1 }, fit: 0.9, maxS: 1.65, whoosh: true, omega: 4.0 });
    b.move(b.at(0.6), cite, { dur: 0.55 });
    b.click(b.at(0.83), cite, { rippleDur: 0.18 });
    b.cursorOut(b.at(0.83) + 0.10, { dir: 'top', dur: 0.20 });
    b.badge(b.at(0.84), { id: 'proof', value: '#14553', label: 'the packet behind the claim', tone: 'info' });
    b.cam(b.at(0.87), { S: 1.0, fx: 960, fy: 520, drift: 0, omega: 5.8 });
    b.unbadge(b.end(0.05), 'proof');
  },
  generic(b) {
    const tab = { sel: '.wb-tab', text: 'AI Forensics' };
    b.cursorIn(b.sec(0.02), tab, { from: 'top', dur: 0.16 });
    b.click(b.sec(0.20), tab, { rippleDur: 0.18 });
    b.cam(b.sec(0.26), { target: '.discovery-card', fit: 0.86, maxS: 1.5, drift: 0.008, whoosh: true, omega: 4.2 });
    b.move(b.at(0.3), '.discovery-generic-btn', { dur: 0.55 });
    b.click(b.at(0.46), '.discovery-generic-btn');
    b.badge(b.at(0.8), { id: 'mapped', value: 'NEW SYSTEM', label: 'processes mapped on their own', tone: 'ok', blip: false });
    b.cursorOut(b.at(0.46) + 0.45, { dir: 'right', dur: 0.45 });
  },
  proof(b) {
    b.cam(b.sec(0.05), { S: 0.95, drift: 0.008 });
    b.badge(b.sec(0.3), { id: 'target', value: 'QNX 8.0.0', label: 'immutable secpol · 14 SHA-256', tone: 'ok' });
    b.cam(b.sec(1.65), { target: '.ws-proof-grid', fit: 0.98, minS: 0.98, maxS: 1.02, drift: 0.008, whoosh: true, omega: 4.0 });
  },
  codelab(b) {
    const nav = 'a.nav-step[href="#step-2"]';
    b.cam(b.sec(0.05), { S: 0.94, drift: 0.006 });
    b.cursorIn(b.sec(0.12), nav, { dur: 0.65, fromX: 0.2 });
    b.badge(b.sec(0.18), { id: 'six', value: '6 steps', label: 'free codelab', tone: 'ok' });
    b.click(b.sec(0.85), nav, {
      action: 'none',
      js: `document.querySelectorAll('.nav-step').forEach((a) => { const on = a.hash === '#step-2'; a.classList.toggle('active', on); if (on) a.setAttribute('aria-current', 'step'); else a.removeAttribute('aria-current'); })`,
    });
    b.scroll(b.sec(0.92), { scroller: 'body', to: '#step-2', offset: 84, dur: 0.85 });
    b.cam(b.sec(1.9), { S: 1.08, fx: 960, fy: 500, drift: 0.006, whoosh: true, omega: 4.0 });
    b.cursorOut(b.sec(1.55), { dir: 'bottom', dur: 0.45 });
  },
  endcard(b) {
    b.js(b.sec(0), `window.__endcardDuration = ${b.end(0) - b.sec(0)}`);
  },
};

// --------------------------------------------------------------------------------------------
// Timeline helpers
// --------------------------------------------------------------------------------------------
const fmtVtt = (sec) => {
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = (sec % 60).toFixed(3).padStart(6, '0');
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:${s}`;
};
const mmss = (sec) => `${String(Math.floor(sec / 60)).padStart(2, '0')}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
const r3 = (x) => Math.round(x * 1000) / 1000;

function groupScenes(timeline) {
  const filmBeats = timeline.flatMap((beat) => {
    if (beat.id !== 15 || beat.scene !== 'codelab') return [beat];
    const proofFrames = Math.round(4.50 * FPS);
    const splitFrame = beat.startFrame + proofFrames;
    if (splitFrame >= beat.endFrame) {
      throw new Error(`Beat 15 is too short for its ${proofFrames}-frame Target & Proof segment`);
    }
    const splitSec = splitFrame / FPS;
    return [
      {
        ...beat,
        scene: 'proof',
        shot: 'proof',
        kicker: 'VERIFIED QNX 8 TARGET',
        endFrame: splitFrame,
        endSec: splitSec,
        frames: proofFrames,
        durSec: proofFrames / FPS,
      },
      {
        ...beat,
        scene: 'codelab',
        shot: 'codelab',
        kicker: 'SIX-STEP CODELAB',
        startFrame: splitFrame,
        startSec: splitSec,
        frames: beat.endFrame - splitFrame,
        durSec: (beat.endFrame - splitFrame) / FPS,
      },
    ];
  });
  const scenes = [];
  for (const beat of filmBeats) {
    const last = scenes.at(-1);
    if (last && last.name === beat.scene) last.beats.push(beat);
    else scenes.push({ name: beat.scene, beats: [beat] });
  }
  for (const [i, s] of scenes.entries()) {
    s.index = i;
    s.startSec = s.beats[0].startSec;
    s.endSec = s.beats.at(-1).endSec;
    s.startFrame = s.beats[0].startFrame;
    s.endFrame = s.beats.at(-1).endFrame;
    s.frames = s.endFrame - s.startFrame;
    s.durSec = s.frames / FPS;
  }
  return scenes;
}

/** Turns SHOTS into stage events + SFX cues for one scene (event times are scene-relative). */
function choreograph(scene, totalScenes) {
  const events = [];
  const cues = [];
  const cue = (kind, t, gainDb = 0, extra = {}) => cues.push({ kind, t: r3(scene.startSec + t), gainDb, ...extra });
  let lastKicker = null;
  const info = {};
  for (const beat of scene.beats) {
    const t0 = beat.startSec - scene.startSec;
    const v0 = beat.voiceStartSec - scene.startSec;
    const push = (ev) => events.push({ ...ev, t: r3(ev.t), order: events.length });
    const b = {
      beat,
      at: (f) => v0 + f * beat.voiceSec,
      sec: (s) => t0 + s,
      end: (s) => t0 + beat.durSec - s,
      cam: (t, o) => {
        push({ type: 'cam', t, ...o });
        if (o.whoosh) cue('whoosh', t + 0.18, o.whooshDb ?? -13, { dur: 0.42, dir: -1 });
      },
      cursorIn: (t, to, o = {}) => push({ type: 'cursorIn', t, to, ...o }),
      move: (t, to, o = {}) => push({ type: 'move', t, to, ...o }),
      cursorOut: (t, o = {}) => push({ type: 'cursorOut', t, ...o }),
      click: (t, target, o = {}) => {
        push({ type: 'click', t, target, ...o });
        cue('click', t, o.clickDb ?? -2);
      },
      js: (t, code) => push({ type: 'js', t, code }),
      scroll: (t, o) => push({ type: 'scroll', t, ...o }),
      badge: (t, o) => {
        push({ type: 'badge', t, ...o });
        if (o.blip !== false) cue('blip', t, -10);
      },
      unbadge: (t, id) => push({ type: 'unbadge', t, id }),
      lower: (t, o) => push({ type: 'lower', t, ...o }),
      sfx: (kind, t, gainDb = 0, extra = {}) => cue(kind, t, gainDb, extra),
    };
    if (beat.kicker && beat.kicker !== lastKicker && scene.name !== 'endcard') {
      const kickerDelay = beat.kickerDelaySec ?? (beat.id === 14 ? 0.28 : 0);
      push({ type: 'kicker', t: t0 + kickerDelay, num: String(beat.id).padStart(2, '0'), text: beat.kicker });
      lastKicker = beat.kicker;
    }
    const shot = SHOTS[beat.shot];
    if (!shot) throw new Error(`No choreography for shot "${beat.shot}"`);
    info[beat.shot] = shot(b) || {};
  }
  if (scene.index < totalScenes - 1) {
    events.push({ type: 'seamOut', t: r3(scene.durSec - 0.32), dur: 0.32, order: events.length });
    cues.push({ kind: 'whoosh', t: r3(scene.endSec - 0.02), gainDb: -8, dur: 0.55, dir: -1 });
  }
  return { events, cues, info };
}

// --------------------------------------------------------------------------------------------
// Docs: beats, chapters, VTT, teleprompter
// --------------------------------------------------------------------------------------------
function splitCaption(text) {
  const parts = text.match(/[^.?!:,;]+[.?!:,;]*/g).map((s) => s.trim()).filter(Boolean);
  const chunks = [];
  for (const p of parts) {
    const last = chunks.at(-1);
    if (last && (last.length + p.length < 44 || p.split(/\s+/).length <= 2)) chunks[chunks.length - 1] = `${last} ${p}`;
    else chunks.push(p);
  }
  return chunks;
}
function wrapLines(text, max = 42) {
  return text.split(/\s+/).reduce((lines, word) => {
    const line = lines.at(-1);
    if (!line || line.length + 1 + word.length > max) lines.push(word);
    else lines[lines.length - 1] = `${line} ${word}`;
    return lines;
  }, []);
}
const weight = (s) => s.replace(/[^a-z0-9]/gi, '').length + 4;

function writeDocs(cfg, timeline, voice) {
  const total = timeline.at(-1).endSec;
  const beatsOut = {
    ...cfg,
    runtimeSec: r3(total),
    voiceSource: voice.source === 'studio' ? 'AEGIS_VOICE_DIR studio narration' : `edge-tts ${cfg.voice.name} ${cfg.voice.rate}`,
    beats: cfg.beats.map((beat) => {
      const tl = timeline.find((t) => t.id === beat.id);
      const { startSec, endSec, voiceStartSec, voiceSec, ...authored } = beat;
      return {
        ...authored,
        startSec: r3(tl.startSec),
        endSec: r3(tl.endSec),
        voiceStartSec: r3(tl.voiceStartSec),
        voiceSec: r3(tl.voiceSec),
      };
    }),
  };
  fs.writeFileSync(BEATS_PATH, `${JSON.stringify(beatsOut, null, 2)}\n`);

  const chapters = cfg.chapters.map((ch) => {
    const beats = timeline.filter((b) => b.chapter === ch.id);
    return {
      id: ch.id,
      startSec: r3(beats[0].startSec),
      endSec: r3(beats.at(-1).endSec),
      tag: ch.tag,
      title: ch.title,
      beats: beats.map((b) => b.id),
      narration: beats.map((b) => b.narration).join(' '),
    };
  });
  fs.writeFileSync(path.join(ASSETS, 'demo-chapters.json'), `${JSON.stringify(chapters, null, 2)}\n`);

  const vtt = ['WEBVTT', '', 'NOTE AegisQNX launch film. Cues are timed from the measured narration of each beat.', ''];
  for (const beat of timeline) {
    const chunks = splitCaption(beat.narration);
    const totalW = chunks.reduce((a, c) => a + weight(c), 0);
    let cursor = beat.voiceStartSec + 0.08;
    const span = beat.voiceSec - 0.3;
    chunks.forEach((c, i) => {
      const end = cursor + (span * weight(c)) / totalW;
      vtt.push(`${beat.id}.${i + 1}`, `${fmtVtt(cursor)} --> ${fmtVtt(Math.min(end, beat.endSec))}`, ...wrapLines(c), '');
      cursor = end;
    });
  }
  fs.writeFileSync(path.join(ASSETS, 'aegis-qnx-demo.vtt'), vtt.join('\n'));

  const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>AegisQNX Launch Film Teleprompter (${mmss(total)})</title>
  <style>
    * { box-sizing: border-box; }
    body { margin: 0; font-family: Inter, -apple-system, "Segoe UI", sans-serif; background: #05080d; color: #e6eef7; }
    header { position: sticky; top: 0; z-index: 2; display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 14px 24px; background: rgba(5,8,13,.95); border-bottom: 1px solid rgba(255,255,255,.1); }
    .clock { font: 700 22px/1 ui-monospace, monospace; color: #3ee6c4; }
    button { background: #0f1b28; color: #f4f8fc; border: 1px solid rgba(62,230,196,.4); border-radius: 8px; padding: 7px 14px; font-weight: 600; cursor: pointer; }
    main { max-width: 920px; margin: 24px auto 80px; padding: 0 20px; display: flex; flex-direction: column; gap: 12px; }
    h2 { margin: 26px 0 4px; font: 700 13px/1 ui-monospace, monospace; letter-spacing: .16em; color: #ffb547; }
    .beat { padding: 16px 20px; border-radius: 12px; background: #0b131d; border: 1px solid rgba(255,255,255,.08); }
    .beat.active { border-color: #3ee6c4; background: #0d1f26; box-shadow: 0 0 0 1px rgba(62,230,196,.35); }
    .meta { font: 600 12px/1.3 ui-monospace, monospace; color: #3ee6c4; margin-bottom: 6px; letter-spacing: .06em; }
    .text { font-size: 23px; line-height: 1.5; }
  </style>
</head>
<body>
  <header>
    <div><strong>AegisQNX Launch Film</strong> · ${timeline.length} beats · Space = play/pause · R = reset</div>
    <div><span class="clock" id="clock">00:00.0 / ${mmss(total)}</span> <button onclick="toggle()">Play / Pause</button> <button onclick="resetPrompt()">Reset</button></div>
  </header>
  <main>
${chapters.map((ch) => `    <h2>${String(ch.id).padStart(2, '0')} · ${esc(ch.tag)} · ${esc(ch.title)} (${mmss(ch.startSec)})</h2>
${timeline.filter((b) => b.chapter === ch.id).map((b) => `    <section class="beat" data-start="${r3(b.startSec)}" data-end="${r3(b.endSec)}">
      <div class="meta">BEAT ${String(b.id).padStart(2, '0')} · ${esc(b.kicker)} · ${mmss(b.startSec)}–${mmss(b.endSec)} · voice ${b.voiceSec.toFixed(2)}s</div>
      <div class="text">${esc(b.narration)}</div>
    </section>`).join('\n')}`).join('\n')}
  </main>
  <script>
    let elapsed = 0, running = false, last = 0;
    const total = ${r3(total)};
    function render() {
      const m = String(Math.floor(elapsed / 60)).padStart(2, '0');
      const s = (elapsed % 60).toFixed(1).padStart(4, '0');
      document.getElementById('clock').textContent = m + ':' + s + ' / ${mmss(total)}';
      document.querySelectorAll('.beat').forEach((el) => {
        const on = elapsed >= Number(el.dataset.start) && elapsed < Number(el.dataset.end);
        if (on && !el.classList.contains('active')) el.scrollIntoView({ block: 'center', behavior: 'smooth' });
        el.classList.toggle('active', on);
      });
    }
    function tick(ts) {
      if (running) { if (last) elapsed = Math.min(total, elapsed + (ts - last) / 1000); last = ts; render(); if (elapsed >= total) running = false; }
      else last = 0;
      requestAnimationFrame(tick);
    }
    function toggle() { running = !running; last = 0; }
    function resetPrompt() { elapsed = 0; running = false; last = 0; render(); }
    addEventListener('keydown', (e) => { if (e.code === 'Space') { e.preventDefault(); toggle(); } if (e.key.toLowerCase() === 'r') resetPrompt(); });
    render(); requestAnimationFrame(tick);
  </script>
</body>
</html>
`;
  fs.writeFileSync(path.join(ASSETS, 'teleprompter.html'), html);
  console.log(`[docs] demo-beats.json · demo-chapters.json · aegis-qnx-demo.vtt · teleprompter.html (${mmss(total)})`);
  return chapters;
}

// --------------------------------------------------------------------------------------------
// Studio pages (end card, thumbnail)
// --------------------------------------------------------------------------------------------
const FONT_STACK = `Inter, 'Segoe UI', system-ui, -apple-system, sans-serif`;
const MONO_STACK = `'JetBrains Mono', ui-monospace, SFMono-Regular, Menlo, monospace`;

// Seven rows of eight road frames, sampled at 10 fps from the verified opening replay.
const REPLAY_FRAMES = 56;
const ENDCARD_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><title>AegisQNX</title>
<style>
  body { margin: 0; height: 100vh; color: #f2f7fc; font-family: ${FONT_STACK}; }
  #card { position: absolute; inset: 0; display: grid; place-items: center; }
  .wrap { width: 1680px; display: grid; grid-template-columns: 860px 1fr; gap: 64px; align-items: center; }
  [data-in] { opacity: 0; }
  .kick { font: 700 18px/1 ${MONO_STACK}; letter-spacing: .2em; color: #75f1db; }
  h1 { margin: 24px 0 16px; font: 850 136px/0.95 ${FONT_STACK}; letter-spacing: -0.055em; display: flex; }
  h1 span { display: inline-block; }
  h1 .q { color: #3ee6c4; }
  .tag { margin: 0 0 44px; font: 450 34px/1.3 ${FONT_STACK}; color: #c9d7e6; letter-spacing: -0.01em; }
  .stats { display: grid; grid-template-columns: 1.05fr 1.1fr 0.85fr; gap: 16px; margin-bottom: 18px; }
  .stat { padding: 20px 22px; border-radius: 16px; background: rgba(12, 22, 33, 0.92); border: 1px solid rgba(255,255,255,.1); }
  .stat b { display: block; font: 800 50px/1 ${MONO_STACK}; letter-spacing: -0.03em; color: #f4f8fc; margin-bottom: 10px; white-space: nowrap; }
  .stat:first-child b { color: #3ee6c4; }
  .stat span { font: 500 17px/1.35 ${FONT_STACK}; color: #9fb2c6; }
  .links { display: grid; grid-template-columns: 1fr 1fr; gap: 16px; }
  .link { padding: 18px 22px; border-radius: 16px; background: #0f2a2c; border: 1px solid rgba(62,230,196,.38); font: 600 20px/1.3 ${MONO_STACK}; color: #e6fbf6; white-space: nowrap; }
  .link em { display: block; font: 800 14px/1 ${FONT_STACK}; font-style: normal; letter-spacing: .16em; text-transform: uppercase; color: #75f1db; margin-bottom: 9px; }
  .credit { margin-top: 26px; font: 500 19px/1 ${FONT_STACK}; color: #8aa0b6; }
  .shot { position: relative; margin: 0; border-radius: 20px; overflow: hidden; aspect-ratio: 2 / 1;
          box-shadow: 0 40px 110px rgba(0,0,0,.6), 0 0 0 1px rgba(160,220,230,.18); }
  .shot #replay { position: absolute; inset: 0; background: url('/__studio/replay.jpg') 0 0 / 800% 700%; }
  #shot { display: none; }
  .shot .split { position: absolute; left: 50%; top: 0; bottom: 0; width: 2px; background: rgba(255,255,255,.55); }
  .caption { margin-top: 18px; font: 500 18px/1.4 ${FONT_STACK}; color: #8aa0b6; }
</style></head>
<body>
<div id="card"><div class="wrap">
  <div>
    <div class="kick" data-in="0.15">QNX 8.0 · FAULT ISOLATION YOU CAN SEE</div>
    <h1><span data-in="0.3" data-y="90">Aegis</span><span class="q" data-in="0.42" data-y="90">QNX</span></h1>
    <p class="tag" data-in="0.62">Follow a fault from the road to the packet.</p>
    <div class="stats">
      <div class="stat" data-in="1.0"><b data-count="12.76" data-dec="2" data-suffix=" m">0</b><span>safe-stop gap from a verified QNX 8 capture</span></div>
      <div class="stat" data-in="1.12"><b data-count="118415" data-sep="1">0</b><span>kernel events in one run</span></div>
      <div class="stat" data-in="1.24"><b data-count="14">0</b><span>verified capture files</span></div>
    </div>
    <div class="links">
      <div class="link" id="cta" data-in="1.7"><em>Open the cockpit</em>pauljones0.github.io/aegis-qnx</div>
      <div class="link" data-in="1.82"><em>Six-step codelab</em>…/aegis-qnx/codelab</div>
    </div>
    <div class="credit" data-in="2.2">Paul Jones · @pauljones0 · MIT licensed</div>
  </div>
  <div>
    <figure class="shot" data-in="0.5" data-y="60"><img id="shot" src="/__studio/replay.jpg" alt="" /><div id="replay"></div><div class="split"></div>
    </figure>
    <div class="caption" data-in="1.4">Chaos Storm replay · One shared program on the left, five isolated processes on the right.</div>
  </div>
</div></div>
<script>
  const els = [...document.querySelectorAll('[data-in]')];
  const replay = document.getElementById('replay');
  const out4 = (k) => 1 - Math.pow(1 - k, 4);
  const fmt = (v, el) => {
    if (el.dataset.sep) return Math.round(v).toLocaleString('en-US') + (el.dataset.suffix || '');
    return v.toFixed(Number(el.dataset.dec || 0)) + (el.dataset.suffix || '');
  };
  window.__studioScene = (t) => {
    const lt = t;
    const progress = Math.min(1, t / Math.max(0.1, window.__endcardDuration - 1 / 30));
    const frame = Math.round(progress * (${REPLAY_FRAMES} - 1));
    replay.style.backgroundPosition = (frame % 8 * 100 / 7) + '% ' + (Math.floor(frame / 8) * 100 / 6) + '%';

    for (const el of els) {
      const d = lt - Number(el.dataset.in);
      if (d < 0) { el.style.opacity = '0'; continue; }
      const k = Math.min(1, d / 0.2);
      const y = Number(el.dataset.y || 46) * (1 - out4(k));
      el.style.opacity = '1';
      el.style.transform = 'translateY(' + y.toFixed(1) + 'px)';
      for (const b of el.querySelectorAll('[data-count]')) {
        const kk = Math.min(1, Math.max(0, (d - 0.05) / 0.9));
        b.textContent = fmt(Number(b.dataset.count) * out4(kk), b);
      }
    }
  };
</script>
</body></html>`;

const THUMB_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><title>thumbnail</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; width: 1280px; height: 720px; overflow: hidden; background: #04070c; font-family: ${FONT_STACK}; }
  .bg { position: absolute; inset: 140px 0 136px; background: url('/__studio/thumb-src.jpg') center 52% / 100% auto no-repeat;
        border-bottom: 1px solid rgba(255,255,255,.08); }
  h1 { position: absolute; inset: 0 0 auto; height: 140px; margin: 0; display: grid; place-content: center; text-align: center;
       font: 900 66px/.94 ${FONT_STACK}; letter-spacing: -.04em; color: #fff; background: #07111d; }
  h1 em { font-style: normal; color: #ffb547; }
  .tag { position: absolute; bottom: 56px; padding: 6px 18px 8px; border-radius: 14px; background: rgba(7,13,21,.96);
         box-shadow: 0 12px 32px rgba(0,0,0,.55); }
  .tag b { display: block; font: 900 42px/0.95 ${FONT_STACK}; letter-spacing: -0.04em; white-space: nowrap; }
  .tag span { display: block; margin-top: 6px; font: 700 16px/1 ${MONO_STACK}; letter-spacing: .11em; color: #c9d7e6; white-space: nowrap; }
  .l { left: 34px; border-left: 8px solid #ff5f57; } .l b { color: #ff5f57; }
  .r { right: 34px; text-align: right; border-right: 8px solid #3ee6c4; } .r b { color: #3ee6c4; }
  .brand { position: absolute; left: 50%; bottom: 12px; transform: translateX(-50%); padding: 8px 20px; border-radius: 999px; background: #3ee6c4; color: #04130f;
           font: 900 20px/1 ${FONT_STACK}; letter-spacing: -0.01em; white-space: nowrap; }
</style></head>
<body>
  <div class="bg"></div>
  <h1>SAME BUG.<em>ONE CAR STOPS.</em></h1>
  <div class="tag l"><b>CRASHED</b><span>ONE SHARED PROGRAM</span></div>
  <div class="tag r"><b>12.76 m</b><span>SAFE STOP · QNX 8.0</span></div>
  <div class="brand">AegisQNX</div>
</body></html>`;

const DEVPOST_THUMB_HTML = `<!doctype html>
<html lang="en"><head><meta charset="utf-8" /><title>AegisQNX Devpost thumbnail</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; width: 1500px; height: 1000px; overflow: hidden; background: #04070c; font-family: ${FONT_STACK}; }
  .bg { position: absolute; inset: 190px 0 170px; background: url('/__studio/thumb-src.jpg') center 52% / 100% auto no-repeat;
        border-bottom: 1px solid rgba(255,255,255,.08); }
  h1 { position: absolute; inset: 0 0 auto; height: 190px; margin: 0; display: flex; align-items: center; justify-content: center; gap: 22px;
       font: 900 82px/.95 ${FONT_STACK}; letter-spacing: -.045em; color: #fff; background: #07111d; white-space: nowrap; }
  h1 em { font-style: normal; color: #ffb547; }
  .tag { position: absolute; bottom: 28px; min-width: 440px; padding: 12px 24px 15px; border-radius: 18px; background: rgba(7,13,21,.96);
         box-shadow: 0 16px 40px rgba(0,0,0,.6); }
  .tag b { display: block; font: 900 58px/.98 ${FONT_STACK}; letter-spacing: -.04em; white-space: nowrap; }
  .tag span { display: block; margin-top: 10px; font: 700 18px/1 ${MONO_STACK}; letter-spacing: .09em; color: #c9d7e6; white-space: nowrap; }
  .l { left: 36px; border-left: 9px solid #ff5f57; } .l b { color: #ff5f57; }
  .r { right: 36px; text-align: right; border-right: 9px solid #3ee6c4; } .r b { color: #3ee6c4; }
  .brand { position: absolute; left: 50%; bottom: 58px; transform: translateX(-50%); padding: 13px 28px; border-radius: 999px; background: #3ee6c4; color: #04130f;
           font: 900 26px/1 ${FONT_STACK}; letter-spacing: -.01em; white-space: nowrap; box-shadow: 0 8px 24px rgba(0,0,0,.35); }
</style></head>
<body>
  <div class="bg"></div>
  <h1><span>SAME BUG.</span><em>ONE CAR STOPS.</em></h1>
  <div class="tag l"><b>CRASHED</b><span>ONE SHARED PROGRAM</span></div>
  <div class="tag r"><b>12.76 m</b><span>SAFE STOP · QNX 8.0</span></div>
  <div class="brand">AegisQNX</div>
</body></html>`;

// --------------------------------------------------------------------------------------------
// Capture
// --------------------------------------------------------------------------------------------
function startEncoder(outFile) {
  const enc = spawn(FFMPEG, [
    '-y', '-loglevel', 'error',
    '-f', 'image2pipe', '-framerate', String(FPS), '-c:v', 'mjpeg', '-i', '-',
    '-vf', 'scale=1920:1080:flags=lanczos:in_range=pc:out_range=tv,format=yuv420p',
    '-c:v', 'libx264', '-level', '4.2', '-preset', 'medium', '-crf', '17', '-tune', 'film', '-r', String(FPS),
    '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709',
    outFile,
  ], { stdio: ['pipe', 'inherit', 'inherit'] });
  const done = new Promise((resolve, reject) => {
    enc.on('exit', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg encoder exited ${code}`))));
  });
  const write = (buf) => new Promise((resolve) => {
    if (enc.stdin.write(buf)) resolve();
    else enc.stdin.once('drain', resolve);
  });
  return { write, end: async () => { enc.stdin.end(); await done; } };
}

async function filmScene(cdp, baseUrl, scene, plan, encoder, opts = {}) {
  const def = SCENES[scene.name];
  await navigate(cdp, baseUrl + def.url);
  try {
    await cdp.waitFor(def.ready, `scene ${scene.name} ready`, 45000);
  } catch (err) {
    const state = await cdp.evaluate(`({ tick: document.querySelector('.timeline-tick')?.textContent, models: window.__aegisModelsLoaded, rows: document.querySelectorAll('tr.ws-pkt-row').length })`);
    throw new Error(`${err.message}: ${JSON.stringify(state)}`);
  }
  await delay(1500);
  if (def.prepare) await cdp.evaluate(def.prepare);
  await cdp.evaluate(STAGE_SRC);
  const spec = {
    subject: def.subject || '#root',
    subjectStyle: def.subjectStyle,
    camStart: def.camStart,
    kickerHold: def.kickerHold,
    seamIn: scene.index > 0,
    events: plan.events,
  };
  await cdp.evaluate(`window.__stageInstall(${JSON.stringify(spec)})`);
  await cdp.evaluate(`window.__studio.setStepped(true)`);
  const watch = def.watch || [];
  const watchExpr = `[${watch.map((w) => `Boolean(${w.expr})`).join(',')}]`;
  const fired = new Set();
  const watchCues = [];
  const stageWarnings = [];
  const t0 = Date.now();
  for (let f = 0; f < scene.frames; f += 1) {
    const t = f / FPS;
    const res = await cdp.evaluate(`(() => {
      ${f > 0 ? `window.__studio.advance(${1000 / FPS});` : ''}
      const log = window.__stage.render(${t});
      return { log, watch: ${watchExpr} };
    })()`);
    for (const line of res.log) {
      const warning = `[stage:${scene.name}] t=${t.toFixed(2)} ${line}`;
      console.warn(`\n${warning}`);
      stageWarnings.push(warning);
    }
    res.watch.forEach((on, i) => {
      if (on && !fired.has(watch[i].id)) {
        fired.add(watch[i].id);
        watchCues.push({ kind: watch[i].kind, t: r3(scene.startSec + t), gainDb: watch[i].gainDb ?? 0, from: watch[i].id });
        console.log(`\n[stage:${scene.name}] ${watch[i].id} on screen at ${(scene.startSec + t).toFixed(2)}s`);
      }
    });
    const replayIndex = (f - FPS) / 3;
    const replayFrame = scene.name === 'storm' && Number.isInteger(replayIndex) && replayIndex >= 0 && replayIndex < REPLAY_FRAMES;
    const thumbFrame = opts.thumbAt !== undefined && f >= opts.thumbAt && fired.has('stop');
    if (replayFrame || thumbFrame) {
      await cdp.evaluate(`(() => { const s = window.__stage; s.ov.style.display = 'none'; s.subject.style.transform = 'none'; s.subject.style.clipPath = 'none'; s.subject.style.setProperty('border-radius', '0', 'important'); })()`);
      if (replayFrame) {
        const clip = await cdp.evaluate(`(() => { const r = document.querySelector('.split-canvas').getBoundingClientRect();
          return { x: r.x, y: r.y, width: r.width, height: r.height, scale: 0.4 }; })()`);
        const { data } = await cdp.call('Page.captureScreenshot', { format: 'jpeg', quality: 90, clip });
        await fsp.writeFile(path.join(RUN, `road-${String(replayIndex).padStart(2, '0')}.jpg`), Buffer.from(data, 'base64'));
      }
      if (thumbFrame) {
        await fsp.writeFile(path.join(RUN, 'thumb-src.jpg'), await captureJpeg(cdp, 95));
        opts.thumbAt = undefined;
      }
      await cdp.evaluate(`(() => { const s = window.__stage; s.ov.style.display = ''; s.subject.style.removeProperty('border-radius'); s.applyCamera(); })()`);
    }
    if (encoder) await encoder.write(await captureJpeg(cdp, 90));
    if (f % 30 === 0) process.stdout.write(`\r[film] ${scene.name} ${f}/${scene.frames} (${((Date.now() - t0) / Math.max(1, f)).toFixed(0)} ms/frame)   `);
  }
  for (const event of watch) {
    if (!fired.has(event.id)) throw new Error(`${scene.name}: ${event.id} never appeared on screen`);
  }
  if (stageWarnings.length) throw new Error(`Studio target failures:\n${stageWarnings.join('\n')}`);
  if (scene.name === 'proof') {
    const proofCheck = await cdp.evaluate(`(() => {
      const grid = document.querySelector('.ws-proof-grid');
      const rows = [...document.querySelectorAll('.digest-row')];
      const last = rows.at(-1);
      const gr = grid?.getBoundingClientRect();
      const lr = last?.getBoundingClientRect();
      return {
        count: rows.length,
        lastText: last?.textContent?.trim() || '',
        gridBottom: gr ? Math.round(gr.bottom) : -1,
        lastBottom: lr ? Math.round(lr.bottom) : -1,
        allVisible: Boolean(gr && lr && lr.bottom <= gr.bottom + 2),
      };
    })()`);
    console.log(`\n[stage:proof] digest rows=${proofCheck.count}, lastBottom=${proofCheck.lastBottom} <= gridBottom=${proofCheck.gridBottom}, allVisible=${proofCheck.allVisible}`);
  }
  if (scene.name === 'codelab') {
    const scrollState = await cdp.evaluate(`({
      scrollTop: document.body.scrollTop,
      scrollHeight: document.body.scrollHeight,
      clientHeight: document.body.clientHeight,
      step2Active: document.querySelector('a.nav-step[href="#step-2"]')?.classList.contains('active'),
      buildVisible: (document.querySelector('#step-2')?.textContent || '').includes('./scripts/build-qnx.sh --check-aarch64'),
    })`);
    if (!(scrollState.scrollTop > 0 && scrollState.scrollHeight > scrollState.clientHeight && scrollState.step2Active && scrollState.buildVisible)) {
      throw new Error(`Codelab Step 2 scroll failed: ${JSON.stringify(scrollState)}`);
    }
    console.log(`\n[stage:codelab] body scrollTop=${scrollState.scrollTop}px; Step 2 dual-arch build command verified`);
  }
  process.stdout.write(`\r[film] ${scene.name} ${scene.frames} frames in ${((Date.now() - t0) / 1000).toFixed(1)}s                \n`);
  await cdp.evaluate(`window.__studio.setStepped(false)`);
  return watchCues;
}

// --------------------------------------------------------------------------------------------
// Audio
// --------------------------------------------------------------------------------------------
function ff(list) {
  return execFileSync(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', ...list], { stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
}

function measure(file) {
  const r = spawnSync(FFMPEG, ['-hide_banner', '-i', file, '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json', '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  const blocks = `${r.stdout}${r.stderr}`.match(/\{[^{}]*"input_i"[^{}]*\}/g);
  if (!blocks) throw new Error(`loudnorm measure failed for ${file}`);
  const j = JSON.parse(blocks.at(-1));
  return { I: Number(j.input_i), TP: Number(j.input_tp), LRA: Number(j.input_lra), thresh: Number(j.input_thresh), offset: Number(j.target_offset) };
}

function findPython() {
  try {
    execFileSync('/usr/bin/python3', ['-c', 'import numpy'], { stdio: 'ignore' });
    return ['/usr/bin/python3'];
  } catch {
    const uv = [process.env.AEGIS_UV, '/usr/bin/uv', '/usr/local/bin/uv', path.join(process.env.HOME || '', '.local/share/mise/installs/uv/latest/.mise-bins/uv')]
      .filter(Boolean).find((p) => fs.existsSync(p));
    if (!uv) throw new Error('NumPy is required for the audio stems (install numpy or uv)');
    return [uv, 'run', '--quiet', '--with', 'numpy', 'python3'];
  }
}

function buildAudio(timeline, cues, total) {
  const first = timeline[0];
  const last = timeline.at(-1);
  const cueSheet = {
    duration: r3(total),
    voice: timeline.map((b) => [r3(b.voiceStartSec), r3(b.voiceEndSec)]),
    // Swell the bed on the cold open, on the hook's held payoff, and under the end card.
    swells: [[0, first.voiceStartSec + 0.1, 3], [first.voiceEndSec + 0.1, first.endSec, 2], [last.voiceEndSec + 0.2, total, 4]],
    tempo: 96,
    cues: [...cues].sort((a, b) => a.t - b.t),
  };
  fs.writeFileSync(path.join(RUN, 'cues.json'), JSON.stringify(cueSheet, null, 1));
  const py = findPython();
  const out = execFileSync(py[0], [...py.slice(1), path.join(__dirname, 'demo-studio-audio.py'), path.join(RUN, 'cues.json'), RUN], { encoding: 'utf8' });
  console.log(`[audio] stems ${out.trim()}`);

  // Voice stem: every beat at its measured start, gently compressed and EQ'd, then normalized.
  const inputs = [];
  const filters = [];
  timeline.forEach((b, i) => {
    inputs.push('-i', b.voiceFile);
    const ms = Math.round(b.voiceStartSec * 1000);
    filters.push(`[${i}:a]aresample=48000,aformat=sample_fmts=fltp:channel_layouts=stereo,adelay=${ms}|${ms}[v${i}]`);
  });
  filters.push(`${timeline.map((_, i) => `[v${i}]`).join('')}amix=inputs=${timeline.length}:normalize=0:dropout_transition=0,apad,atrim=0:${total.toFixed(3)},highpass=f=75,equalizer=f=3200:t=q:w=1.1:g=2.2,equalizer=f=220:t=q:w=1:g=-1.5,acompressor=threshold=-21dB:ratio=2.6:attack=6:release=140:makeup=2[vo]`);
  const voiceRaw = path.join(RUN, 'voice-raw.wav');
  ff([...inputs, '-filter_complex', filters.join(';'), '-map', '[vo]', '-ar', '48000', '-ac', '2', voiceRaw]);
  const vm = measure(voiceRaw);
  const voiceWav = path.join(RUN, 'voice.wav');
  ff(['-i', voiceRaw, '-af', `volume=${(-16 - vm.I).toFixed(2)}dB`, '-ar', '48000', voiceWav]);

  // Music: the (already ducked) bed sits ~12 LU under the voice on average.
  const mm = measure(path.join(RUN, 'music.wav'));
  const musicGain = -28 - mm.I;
  const mixRaw = path.join(RUN, 'mix-raw.wav');
  ff([
    '-i', voiceWav, '-i', path.join(RUN, 'music.wav'), '-i', path.join(RUN, 'sfx.wav'),
    '-filter_complex',
    `[1:a]volume=${musicGain.toFixed(2)}dB[m];[2:a]volume=-3dB[s];[0:a][m][s]amix=inputs=3:normalize=0:dropout_transition=0,atrim=0:${total.toFixed(3)}[mx]`,
    '-map', '[mx]', '-ar', '48000', '-ac', '2', mixRaw,
  ]);
  const xm = measure(mixRaw);
  const mix = path.join(RUN, 'mix.wav');
  ff(['-i', mixRaw, '-af',
    `loudnorm=I=-16:TP=-1.5:LRA=11:measured_I=${xm.I}:measured_TP=${xm.TP}:measured_LRA=${xm.LRA}:measured_thresh=${xm.thresh}:offset=${xm.offset}:linear=true,aresample=48000`,
    '-ar', '48000', '-ac', '2', mix]);
  const fm = measure(mix);
  console.log(`[audio] voice ${vm.I.toFixed(1)}→-16 LUFS · music gain ${musicGain.toFixed(1)} dB · final ${fm.I.toFixed(1)} LUFS / TP ${fm.TP.toFixed(1)} dBTP`);
  return { mix, final: fm };
}

// --------------------------------------------------------------------------------------------
// Main
// --------------------------------------------------------------------------------------------
async function main() {
  if (!fs.existsSync(path.join(DOCS, 'index.html'))) throw new Error('Missing docs/index.html · run "npm run build:pages" first');
  await fsp.mkdir(RUN, { recursive: true });
  const cfg = JSON.parse(fs.readFileSync(BEATS_PATH, 'utf8'));
  if (cfg.beats.length < 10 || cfg.beats.length > 16) throw new Error('demo-beats.json must hold 10 to 16 beats');
  const voice = prepareVoice(cfg.beats, { root: ROOT, voiceCfg: cfg.voice });
  const timeline = buildTimeline(cfg.beats, voice, FPS);
  const total = timeline.at(-1).endSec;
  const totalFrames = timeline.at(-1).endFrame;
  console.log(`[timeline] ${timeline.length} beats · ${total.toFixed(2)}s · ${totalFrames} frames (${voice.source})`);
  if (total < 85 || total > 130) throw new Error(`Runtime ${total.toFixed(1)}s is outside 85–130 s`);
  if (total < 95 || total > 120) console.warn(`[timeline] warning: ${total.toFixed(1)}s is outside the 95–120 s target`);

  const scenes = groupScenes(timeline);
  const plans = scenes.map((s) => choreograph(s, scenes.length));
  if (!ONLY_SCENE) writeDocs(cfg, timeline, voice);

  const videoPath = path.join(RUN, ONLY_SCENE ? `scene-${ONLY_SCENE}.mp4` : 'video.mp4');
  const capturedCuesPath = path.join(RUN, 'capture-cues.json');
  let watchCues = [];
  if (!SKIP_CAPTURE) {
    const { server, port } = await startStaticServer(DOCS, {
      '/__studio/endcard.html': { body: ENDCARD_HTML, type: 'text/html; charset=utf-8' },
      '/__studio/thumbnail.html': { body: THUMB_HTML, type: 'text/html; charset=utf-8' },
      '/__studio/devpost-thumbnail.html': { body: DEVPOST_THUMB_HTML, type: 'text/html; charset=utf-8' },
      '/__studio/replay.jpg': { file: path.join(RUN, 'replay.jpg'), type: 'image/jpeg' },
      '/__studio/thumb-src.jpg': { file: path.join(RUN, 'thumb-src.jpg'), type: 'image/jpeg' },
    });
    const profile = await fsp.mkdtemp(path.join(RUN, 'chromium-'));
    let chrome, cdp;
    try {
      ({ chrome, cdp } = await launchChromium(profile));
      await installVirtualClock(cdp);
      const baseUrl = `http://127.0.0.1:${port}`;
      const encoder = startEncoder(videoPath);
      const needsReplay = ONLY_SCENE === 'endcard' && !fs.existsSync(path.join(RUN, 'replay.jpg'));
      for (const [i, scene] of scenes.entries()) {
        const replayOnly = needsReplay && scene.name === 'storm';
        if (ONLY_SCENE && scene.name !== ONLY_SCENE && !replayOnly) continue;
        const opts = {};
        if (scene.name === 'storm') opts.thumbAt = Math.round(plans[i].info.hook.thumbAt * FPS);
        const take = replayOnly ? { ...scene, frames: Math.max(opts.thumbAt + 1, FPS + 3 * REPLAY_FRAMES) } : scene;
        watchCues.push(...(await filmScene(cdp, baseUrl, take, plans[i], replayOnly ? null : encoder, opts)));
        if (scene.name === 'storm') {
          if (opts.thumbAt !== undefined) throw new Error('Opening replay did not reach a verified safe stop');
          ff(['-i', path.join(RUN, 'road-%02d.jpg'), '-vf', 'scale=640:320:force_original_aspect_ratio=increase,crop=640:320,tile=8x7',
            '-frames:v', '1', '-q:v', '2', path.join(RUN, 'replay.jpg')]);
        }
      }
      await encoder.end();
      if (!ONLY_SCENE) {
        fs.writeFileSync(capturedCuesPath, JSON.stringify(watchCues, null, 1));
        await cdp.call('Emulation.setDeviceMetricsOverride', { width: 1920, height: 1080, deviceScaleFactor: 1, mobile: false });
        await navigate(cdp, `${baseUrl}${app({ ...chaos, tick: '75', trace: '0' })}`);
        await cdp.waitFor(`${stageReady} && ${tickReady(75)}`, 'settled T75 thumbnail source', 45000);
        await delay(1200);
        await fsp.writeFile(path.join(RUN, 'thumb-src.jpg'), await captureJpeg(cdp, 95));
        for (const shot of [
          { route: 'thumbnail.html', width: 1280, height: 720, file: 'thumb-raw.png' },
          { route: 'devpost-thumbnail.html', width: 1500, height: 1000, file: 'devpost-thumb-raw.png' },
        ]) {
          await cdp.call('Emulation.setDeviceMetricsOverride', { width: shot.width, height: shot.height, deviceScaleFactor: 1, mobile: false });
          await navigate(cdp, `${baseUrl}/__studio/${shot.route}`);
          await cdp.waitFor(`document.readyState === 'complete' && [...document.images].every((img) => img.complete)`, `${shot.route} ready`);
          await delay(900);
          const { data } = await cdp.call('Page.captureScreenshot', { format: 'png' });
          await fsp.writeFile(path.join(RUN, shot.file), Buffer.from(data, 'base64'));
        }
      }
    } finally {
      cdp?.close();
      if (chrome && !chrome.killed) chrome.kill('SIGTERM');
      server.close();
      await delay(300);
      await fsp.rm(profile, { recursive: true, force: true });
    }
  } else {
    if (!fs.existsSync(videoPath)) throw new Error('--skip-capture needs .run/studio/video.mp4');
    watchCues = JSON.parse(fs.readFileSync(capturedCuesPath, 'utf8'));
  }
  if (ONLY_SCENE) {
    console.log(`[film] preview → ${path.relative(ROOT, videoPath)}`);
    return;
  }

  const frames = Number(execFileSync(FFPROBE, ['-v', 'error', '-count_packets', '-select_streams', 'v:0', '-show_entries', 'stream=nb_read_packets', '-of', 'csv=p=0', videoPath], { encoding: 'utf8' }).trim().replace(/,$/, ''));
  if (frames !== totalFrames) throw new Error(`Filmed ${frames} frames, timeline needs ${totalFrames}`);

  // Audio: planned cues (clicks, whooshes, blips, chimes) + cues observed on screen (impact, safe stop, import).
  const cues = [...plans.flatMap((p) => p.cues), ...watchCues];
  const { final } = buildAudio(timeline, cues, total);

  const mp4 = path.join(ASSETS, 'aegis-qnx-demo.mp4');
  ff([
    '-i', videoPath, '-i', path.join(RUN, 'mix.wav'), '-i', path.join(ASSETS, 'aegis-qnx-demo.vtt'),
    '-map', '0:v:0', '-map', '1:a:0', '-map', '2:s:0',
    // Delivery encode: high-profile H.264 with a VBV cap keeps the master small enough for Git/Devpost.
    '-c:v', 'libx264', '-level', '4.2', '-preset', 'slow', '-crf', '21', '-maxrate', '4M', '-bufsize', '8M', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
    '-color_range', 'tv', '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-r', String(FPS),
    '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-ac', '2',
    '-c:s', 'mov_text', '-metadata:s:s:0', 'language=eng', '-metadata:s:s:0', 'title=English',
    '-metadata:s:a:0', 'language=eng', '-metadata', 'title=AegisQNX: follow a fault from the road to the packet',
    '-t', total.toFixed(3), '-movflags', '+faststart', mp4,
  ]);

  // GIF: crash-vs-save hook + the policy key flip (cursor press, ripple, camera push).
  const hook = timeline[0];
  const keyFlip = timeline.find((b) => b.shot === 'diff');
  const gif = path.join(ASSETS, 'aegis-qnx-demo.gif');
  const segA = [0.7, Math.min(hook.endSec - 0.3, 7.05)];
  const segB = [keyFlip.startSec - 0.35, keyFlip.startSec + 1.35];
  const gifFilter = (gfps, colors) => `[0:v]trim=${segA[0]}:${segA[1].toFixed(3)},setpts=PTS-STARTPTS[a];[0:v]trim=${segB[0].toFixed(3)}:${segB[1].toFixed(3)},setpts=PTS-STARTPTS[b];[a][b]concat=n=2:v=1:a=0,fps=${gfps},scale=960:540:flags=lanczos,split[s0][s1];[s0]palettegen=max_colors=${colors}:stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle`;
  for (const [gfps, colors] of [[12, 128], [10, 96], [10, 64], [10, 48], [10, 32]]) {
    ff(['-i', mp4, '-filter_complex', gifFilter(gfps, colors), '-loop', '0', gif]);
    if (fs.statSync(gif).size < 8_000_000) break;
  }

  if (fs.statSync(gif).size >= 8_000_000) throw new Error('GIF exceeds the 8 MB delivery limit');

  if (fs.statSync(mp4).size >= 60_000_000) throw new Error('MP4 exceeds the 60 MB delivery limit');

  const deliverThumbnail = (rawName, outName) => {
    const raw = path.join(RUN, rawName);
    const out = path.join(ASSETS, outName);
    if (!fs.existsSync(raw)) throw new Error(`Missing rendered thumbnail ${rawName}`);
    fs.copyFileSync(raw, out);
    if (fs.statSync(out).size > 1.9 * 1024 * 1024) {
      ff(['-i', raw, '-vf', 'split[a][b];[a]palettegen=max_colors=256:stats_mode=full[p];[b][p]paletteuse=dither=sierra2_4a', out]);
    }
    if (fs.statSync(out).size >= 2_000_000) throw new Error(`${outName} exceeds the 2 MB delivery limit`);
    return out;
  };
  const thumb = deliverThumbnail('thumb-raw.png', 'youtube-thumbnail.png');
  const devpostThumb = deliverThumbnail('devpost-thumb-raw.png', 'devpost-thumbnail.png');

  const mb = (f) => (fs.statSync(f).size / 1024 / 1024).toFixed(2);
  console.log(`[done] ${path.relative(ROOT, mp4)} ${mb(mp4)} MB · ${total.toFixed(2)}s · ${final.I.toFixed(1)} LUFS`);
  console.log(`[done] ${path.relative(ROOT, gif)} ${mb(gif)} MB · ${path.relative(ROOT, thumb)} ${mb(thumb)} MB · ${path.relative(ROOT, devpostThumb)} ${mb(devpostThumb)} MB`);
}

main().catch((err) => {
  console.error('[video] FAILED:', err);
  process.exit(1);
});
