#!/usr/bin/env node
/**
 * Build standalone static GitHub Pages bundle into `docs/`:
 *  - `docs/index.html` + `docs/assets/` + `docs/data/` + `docs/models/` + `docs/tools/` (via `vite build --base ./`)
 *  - `docs/codelab/index.html` rendered natively from `codelab/markdown/automotive/qnx8-aegis-wireshark-ev.md`
 *  - `docs/.nojekyll`
 */
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT = path.resolve(__dirname, '..');
const DOCS_DIR = path.join(ROOT, 'docs');
const CODELAB_MD = path.join(ROOT, 'codelab', 'markdown', 'automotive', 'qnx8-aegis-wireshark-ev.md');
const CODELAB_OUT = path.join(DOCS_DIR, 'codelab', 'index.html');

function escapeHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function sanitizeHref(raw) {
  const decoded = String(raw)
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .trim();
  if (/^(https?:\/\/|\/(?!\/)|#|\.\.?\/)/i.test(decoded)) {
    return decoded;
  }
  return '#';
}

export function renderInline(md) {
  let out = escapeHtml(md);
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_m, label, url) => {
    const safeUrl = sanitizeHref(url);
    const isExternal = /^https?:\/\//i.test(safeUrl);
    return `<a href="${escapeHtml(safeUrl)}"${isExternal ? ' rel="noopener noreferrer"' : ''}>${label}</a>`;
  });
  return out;
}

function parseCodelabMarkdown(raw) {
  const lines = raw.split(/\r?\n/);
  const meta = {};
  let i = 0;
  while (i < lines.length && !lines[i].startsWith('## ')) {
    const l = lines[i].trim();
    const colon = l.indexOf(':');
    if (colon > 0) {
      meta[l.slice(0, colon).trim().toLowerCase()] = l.slice(colon + 1).trim();
    }
    i += 1;
  }

  const steps = [];
  let cur = null;
  while (i < lines.length) {
    const line = lines[i];
    if (line.startsWith('## ')) {
      if (cur) steps.push(cur);
      cur = { title: line.slice(3).trim(), duration: '03:00', blocks: [] };
      i += 1;
      if (i < lines.length && lines[i].startsWith('Duration:')) {
        cur.duration = lines[i].slice('Duration:'.length).trim();
        i += 1;
      }
      continue;
    }
    if (!cur) {
      i += 1;
      continue;
    }
    if (line.trim().startsWith('```')) {
      const lang = line.trim().slice(3).trim() || 'text';
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1;
      const nonEmpty = codeLines.filter((l) => l.trim().length > 0);
      const minIndent = nonEmpty.reduce((m, l) => {
        const ind = l.match(/^ */)?.[0].length ?? 0;
        return Math.min(m, ind);
      }, Infinity);
      const dedented = Number.isFinite(minIndent) && minIndent > 0
        ? codeLines.map((l) => l.slice(Math.min(minIndent, l.length)))
        : codeLines;
      cur.blocks.push({ type: 'code', lang, text: dedented.join('\n') });
      continue;
    }
    if (line === 'Positive' && i + 1 < lines.length && lines[i + 1].startsWith(':')) {
      const msg = lines[i + 1].slice(1).trim();
      cur.blocks.push({ type: 'callout', text: msg });
      i += 2;
      continue;
    }
    if (line.trim() === '') {
      i += 1;
      continue;
    }
    const firstNumMatch = line.trim().match(/^(\d+)\.\s+/);
    if (firstNumMatch || line.trim().startsWith('- ')) {
      const ordered = Boolean(firstNumMatch);
      const start = ordered ? Number(firstNumMatch[1]) : 1;
      const items = [];
      while (i < lines.length && (/^\d+\.\s+/.test(lines[i].trim()) || lines[i].trim().startsWith('- '))) {
        items.push(lines[i].trim().replace(/^\d+\.\s+|-\s+/, ''));
        i += 1;
      }
      cur.blocks.push({ type: ordered ? 'ol' : 'ul', items, start });
      continue;
    }
    const paraLines = [line];
    i += 1;
    while (
      i < lines.length &&
      lines[i].trim() !== '' &&
      !lines[i].startsWith('## ') &&
      !lines[i].trim().startsWith('```') &&
      !lines[i].trim().startsWith('- ') &&
      !/^\d+\.\s+/.test(lines[i].trim()) &&
      lines[i] !== 'Positive'
    ) {
      paraLines.push(lines[i]);
      i += 1;
    }
    cur.blocks.push({ type: 'p', text: paraLines.join(' ') });
  }
  if (cur) steps.push(cur);
  return { meta, steps };
}

function buildCodelabHtml() {
  const raw = fs.readFileSync(CODELAB_MD, 'utf8');
  const { meta, steps } = parseCodelabMarkdown(raw);
  const totalSteps = steps.length;
  const stepsHtml = steps
    .map(
      (st, idx) => `
      <section class="step-card" id="step-${idx + 1}" data-step="${idx}">
        <div class="step-head">
          <span class="step-num">${idx + 1}</span>
          <h2>${escapeHtml(st.title)}</h2>
          <span class="step-dur">Duration ${escapeHtml(st.duration)}</span>
          <label class="step-done-toggle">
            <input type="checkbox" class="step-done-cb" data-step-idx="${idx}" aria-label="Mark step ${idx + 1} complete" />
            <span>Done</span>
          </label>
        </div>
        ${st.blocks
          .map((b) => {
            if (b.type === 'code') {
              return `<div class="code-wrap"><div class="code-top"><span>${escapeHtml(b.lang)}</span><button type="button" class="copy-btn" aria-label="Copy code snippet" onclick="copyCode(this)">Copy</button></div><pre><code>${escapeHtml(b.text)}</code></pre></div>`;
            }
            if (b.type === 'callout') {
              return `<div class="callout">${renderInline(b.text)}</div>`;
            }
            if (b.type === 'ol' || b.type === 'ul') {
              const tag = b.type;
              const startAttr = tag === 'ol' && (b.start ?? 1) > 1 ? ` start="${b.start}"` : '';
              return `<${tag}${startAttr}>${b.items.map((it) => `<li>${renderInline(it)}</li>`).join('')}</${tag}>`;
            }
            return `<p>${renderInline(b.text)}</p>`;
          })
          .join('\n')}
        <div class="step-nav-footer">
          ${idx > 0 ? `<a class="step-footer-link" href="#step-${idx}">← Previous: Step ${idx}</a>` : '<span></span>'}
          ${idx + 1 < totalSteps ? `<a class="step-footer-link" href="#step-${idx + 2}">Next: Step ${idx + 2} →</a>` : '<a class="step-footer-link" href="../index.html">Open Live 3D Cockpit →</a>'}
        </div>
      </section>`,
    )
    .join('\n');

  const navHtml = steps
    .map(
      (st, idx) =>
        `<a class="nav-step ${idx === 0 ? 'active' : ''}" href="#step-${idx + 1}" data-step-idx="${idx}"${idx === 0 ? ' aria-current="step"' : ''}><span class="nav-num">${idx + 1}</span><span class="nav-label">${escapeHtml(st.title)}</span></a>`,
    )
    .join('\n');

  return `<!doctype html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <script>
    (function(){
      try {
        var params = new URLSearchParams(window.location.search);
        var q = params.get('theme');
        var saved = localStorage.getItem('aegis_codelab_theme');
        var t = (q === 'light' || q === 'dark') ? q : (saved === 'light' || saved === 'dark') ? saved : 'dark';
        document.documentElement.dataset.theme = t;
      } catch (e) {}
    })();
  </script>
  <link
    rel="icon"
    type="image/svg+xml"
    href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%230b0f16'/%3E%3Cpath d='M16 5L26 9.5v7c0 5.6-4.2 9.8-10 11.5C10.2 26.3 6 22.1 6 16.5v-7L16 5z' fill='none' stroke='%232dd4bf' stroke-width='2.2'/%3E%3Ccircle cx='16' cy='16' r='3' fill='%232dd4bf'/%3E%3C/svg%3E"
  />
  <title>${escapeHtml(meta.title || 'AegisQNX QNX 8.0 Codelab')}</title>
  <style>
    :root, [data-theme='dark'] {
      color-scheme: dark;
      --bg: #0b0f16;
      --card: #121822;
      --code-bg: #070a0f;
      --code-top: rgba(255,255,255,0.05);
      --code-inline: rgba(255,255,255,0.09);
      --header-bg: rgba(11,15,22,0.92);
      --ink: #e8eef6;
      --muted: #94a3b8;
      --accent: #2dd4bf;
      --accent-soft: rgba(45,212,191,0.14);
      --accent-border: rgba(45,212,191,0.38);
      --border: rgba(255,255,255,0.12);
      --focus-ring: #38bdf8;
      --scroll-track: rgba(15,23,42,0.45);
      --scroll-thumb: rgba(148,163,184,0.38);
    }
    [data-theme='light'] {
      color-scheme: light;
      --bg: #eef2f6;
      --card: #ffffff;
      --code-bg: #f8fafc;
      --code-top: rgba(15,23,42,0.06);
      --code-inline: rgba(15,23,42,0.08);
      --header-bg: rgba(248,250,252,0.94);
      --ink: #0f172a;
      --muted: #475569;
      --accent: #0f766e;
      --accent-soft: rgba(15,118,110,0.12);
      --accent-border: rgba(15,118,110,0.34);
      --border: rgba(15,23,42,0.14);
      --focus-ring: #0369a1;
      --scroll-track: rgba(15,23,42,0.06);
      --scroll-thumb: rgba(15,23,42,0.28);
    }
    * { box-sizing: border-box; scrollbar-width: thin; scrollbar-color: var(--scroll-thumb) var(--scroll-track); }
    ::-webkit-scrollbar { width: 8px; height: 8px; }
    ::-webkit-scrollbar-track { background: var(--scroll-track); }
    ::-webkit-scrollbar-thumb { background: var(--scroll-thumb); border-radius: 999px; border: 2px solid transparent; background-clip: content-box; }
    :focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }
    @media (prefers-reduced-motion: reduce) { *, *::before, *::after { animation-duration: 0.01ms !important; transition-duration: 0.01ms !important; scroll-behavior: auto !important; } }
    html, body { margin: 0; padding: 0; max-width: 100%; overflow-x: clip; }
    body { font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif; background: var(--bg); color: var(--ink); line-height: 1.55; }
    .skip-link { position: fixed; top: -80px; left: 12px; z-index: 60; padding: 7px 12px; border-radius: 8px; background: var(--card); color: var(--ink); border: 2px solid var(--focus-ring); text-decoration: none; font-size: 12.5px; font-weight: 600; }
    .skip-link:focus { top: 10px; }
    header { position: sticky; top: 0; z-index: 30; display: flex; align-items: center; justify-content: space-between; gap: 12px; flex-wrap: wrap; padding: 12px 20px; background: var(--header-bg); backdrop-filter: blur(10px); border-bottom: 1px solid var(--border); }
    .header-left { display: flex; align-items: center; gap: 10px; min-width: 0; }
    .header-actions { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; }
    .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 15px; color: var(--ink); }
    .menu-btn { display: none; align-items: center; gap: 6px; padding: 6px 10px; border-radius: 8px; background: var(--card); color: var(--ink); border: 1px solid var(--border); font: inherit; font-size: 12.5px; font-weight: 600; cursor: pointer; }
    .theme-btn { display: inline-flex; align-items: center; gap: 6px; padding: 6px 11px; border-radius: 999px; background: var(--card); color: var(--ink); border: 1px solid var(--border); font: inherit; font-size: 12.5px; font-weight: 600; cursor: pointer; }
    .pill { display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; border-radius: 999px; background: var(--accent-soft); color: var(--accent); text-decoration: none; font-size: 12.5px; font-weight: 600; border: 1px solid var(--accent-border); white-space: nowrap; }
    .layout { max-width: 1200px; margin: 0 auto; display: grid; grid-template-columns: 280px minmax(0, 1fr); gap: 24px; padding: 24px; }
    aside { position: sticky; top: 72px; align-self: start; background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 12px; min-width: 0; }
    .nav-progress-wrap { padding: 4px 6px 10px; margin-bottom: 8px; border-bottom: 1px solid var(--border); }
    .nav-progress-label { font-size: 11.5px; font-weight: 600; color: var(--muted); margin-bottom: 6px; display: flex; justify-content: space-between; }
    .nav-progress-track { height: 5px; border-radius: 999px; background: var(--code-inline); overflow: hidden; }
    .nav-progress-fill { height: 100%; width: 0%; background: var(--accent); border-radius: 999px; transition: width 0.2s ease; }
    .nav-step { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 8px; color: var(--muted); text-decoration: none; font-size: 13px; margin-bottom: 4px; }
    .nav-step:hover, .nav-step.active { background: var(--accent-soft); color: var(--ink); }
    .nav-step.done .nav-num { background: var(--accent); color: var(--bg); }
    .nav-num, .step-num { width: 22px; height: 22px; border-radius: 999px; display: inline-grid; place-items: center; background: var(--accent-soft); color: var(--accent); font-size: 11px; font-weight: 700; flex-shrink: 0; }
    main { min-width: 0; }
    .hero { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 20px 24px; margin-bottom: 18px; min-width: 0; }
    .hero h1 { margin: 0 0 8px; font-size: 24px; line-height: 1.25; }
    .hero-meta { color: var(--muted); font-size: 12.5px; overflow-wrap: anywhere; }
    .step-card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 20px 24px; margin-bottom: 18px; scroll-margin-top: 76px; min-width: 0; }
    .step-head { display: flex; align-items: center; flex-wrap: wrap; gap: 10px; margin-bottom: 12px; border-bottom: 1px solid var(--border); padding-bottom: 10px; }
    .step-head h2 { margin: 0; font-size: 18px; flex: 1 1 200px; min-width: 0; }
    .step-dur { color: var(--muted); font-size: 12px; font-family: monospace; white-space: nowrap; }
    .step-done-toggle { display: inline-flex; align-items: center; gap: 5px; font-size: 12px; color: var(--muted); cursor: pointer; user-select: none; }
    .step-done-toggle input { accent-color: var(--accent); cursor: pointer; }
    .code-wrap { margin: 12px 0; border-radius: 8px; overflow: hidden; border: 1px solid var(--border); background: var(--code-bg); max-width: 100%; }
    .code-top { display: flex; justify-content: space-between; align-items: center; padding: 5px 12px; background: var(--code-top); font-size: 11px; font-family: monospace; color: var(--muted); }
    .copy-btn { background: transparent; border: 1px solid var(--border); color: var(--ink); padding: 3px 9px; border-radius: 4px; cursor: pointer; font-size: 11px; }
    .copy-btn:hover { background: var(--accent-soft); border-color: var(--accent-border); }
    pre { margin: 0; padding: 12px; max-width: 100%; overflow-x: auto; font-size: 12px; font-family: "JetBrains Mono", ui-monospace, monospace; }
    code { font-family: "JetBrains Mono", ui-monospace, monospace; background: var(--code-inline); padding: 1px 5px; border-radius: 4px; font-size: 0.9em; overflow-wrap: anywhere; }
    pre code { background: transparent; padding: 0; overflow-wrap: normal; }
    .callout { margin: 12px 0; padding: 12px 14px; border-left: 3px solid var(--accent); background: var(--accent-soft); border-radius: 6px; font-size: 13.5px; }
    .step-nav-footer { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-top: 16px; padding-top: 12px; border-top: 1px solid var(--border); font-size: 12.5px; font-weight: 600; }
    .step-footer-link { text-decoration: none; color: var(--accent); }
    .step-footer-link:hover { text-decoration: underline; }
    .drawer-scrim { display: none; }
    a { color: var(--accent); }
    @media (max-width: 900px) {
      .menu-btn { display: inline-flex; }
      .layout { grid-template-columns: minmax(0, 1fr); padding: 14px; gap: 16px; }
      aside { position: fixed; top: 0; left: 0; bottom: 0; width: min(300px, 85vw); z-index: 50; border-radius: 0; overflow-y: auto; transform: translateX(-105%); transition: transform 0.2s ease; box-shadow: 0 12px 36px rgba(0,0,0,0.4); }
      aside.open { transform: translateX(0); }
      .drawer-scrim.open { display: block; position: fixed; inset: 0; z-index: 45; background: rgba(0,0,0,0.5); border: none; padding: 0; }
      header { padding: 10px 14px; }
      .hero, .step-card { padding: 16px; }
      .hero h1 { font-size: 20px; }
    }
    @media (max-width: 480px) {
      header { padding: 10px 12px; }
      .brand { font-size: 13.5px; }
      .pill, .theme-btn, .menu-btn { padding: 5px 9px; font-size: 11.5px; }
      .hero, .step-card { padding: 14px 12px; }
    }
  </style>
</head>
<body>
  <a class="skip-link" href="#codelab-main">Skip to codelab steps</a>
  <header>
    <div class="header-left">
      <button type="button" class="menu-btn" id="drawerToggle" aria-label="Toggle steps navigation" aria-controls="codelab-sidebar" aria-expanded="false">Steps (${totalSteps})</button>
      <div class="brand">QNX 8.0 Codelab · AegisQNX</div>
    </div>
    <div class="header-actions">
      <button type="button" class="theme-btn" id="themeToggle" aria-label="Toggle light or dark theme">Light Theme</button>
      <a class="pill" href="../index.html">Launch Live 3D Cockpit →</a>
    </div>
  </header>
  <button type="button" class="drawer-scrim" id="drawerScrim" aria-label="Close steps navigation" tabindex="-1"></button>
  <div class="layout">
    <aside id="codelab-sidebar" aria-label="Codelab navigation">
      <div class="nav-progress-wrap">
        <div class="nav-progress-label"><span>Progress</span><span id="progressLabel">0 / ${totalSteps}</span></div>
        <div class="nav-progress-track"><div class="nav-progress-fill" id="progressFill"></div></div>
      </div>
      <nav aria-label="Codelab steps">
        ${navHtml}
      </nav>
    </aside>
    <main id="codelab-main" tabindex="-1">
      <div class="hero">
        <h1>${escapeHtml(meta.title || 'AegisQNX Codelab')}</h1>
        <div class="hero-meta">ID: ${escapeHtml(meta.id || '')} · Categories: ${escapeHtml(meta.categories || '')} · Status: ${escapeHtml(meta.status || 'published')}</div>
        <p>${renderInline(meta.summary || '')}</p>
      </div>
      ${stepsHtml}
    </main>
  </div>
  <script>
    function copyCode(btn) {
      const code = btn.closest('.code-wrap').querySelector('code').textContent;
      const done = () => {
        btn.textContent = 'Copied!';
        setTimeout(() => { btn.textContent = 'Copy'; }, 1200);
      };
      const fallback = () => {
        try {
          const ta = document.createElement('textarea');
          ta.value = code;
          ta.setAttribute('readonly', '');
          ta.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0;';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          document.body.removeChild(ta);
        } catch {}
        done();
      };
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(code).then(done).catch(fallback);
      } else {
        fallback();
      }
    }
    const navLinks = Array.from(document.querySelectorAll('.nav-step'));
    const sections = Array.from(document.querySelectorAll('.step-card'));
    const themeToggle = document.getElementById('themeToggle');
    const drawerToggle = document.getElementById('drawerToggle');
    const sidebar = document.getElementById('codelab-sidebar');
    const drawerScrim = document.getElementById('drawerScrim');
    const checkboxes = Array.from(document.querySelectorAll('.step-done-cb'));
    const progressLabel = document.getElementById('progressLabel');
    const progressFill = document.getElementById('progressFill');
    let clickLockUntil = 0;

    function syncThemeBtn() {
      if (!themeToggle) return;
      const cur = document.documentElement.dataset.theme === 'light' ? 'light' : 'dark';
      themeToggle.textContent = cur === 'light' ? 'Dark Theme' : 'Light Theme';
    }
    syncThemeBtn();
    themeToggle?.addEventListener('click', () => {
      const next = document.documentElement.dataset.theme === 'light' ? 'dark' : 'light';
      document.documentElement.dataset.theme = next;
      try { localStorage.setItem('aegis_codelab_theme', next); } catch {}
      syncThemeBtn();
    });

    function setDrawerOpen(open) {
      sidebar?.classList.toggle('open', open);
      drawerScrim?.classList.toggle('open', open);
      drawerToggle?.setAttribute('aria-expanded', open ? 'true' : 'false');
    }
    drawerToggle?.addEventListener('click', () => {
      const isOpen = sidebar?.classList.contains('open');
      setDrawerOpen(!isOpen);
    });
    drawerScrim?.addEventListener('click', () => setDrawerOpen(false));
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && sidebar?.classList.contains('open')) {
        setDrawerOpen(false);
        drawerToggle?.focus();
      }
    });

    function loadDoneSteps() {
      try {
        const raw = localStorage.getItem('aegis_codelab_done');
        const arr = raw ? JSON.parse(raw) : [];
        return new Set(Array.isArray(arr) ? arr.filter((n) => Number.isInteger(n)) : []);
      } catch { return new Set(); }
    }
    const doneSteps = loadDoneSteps();
    function syncProgress() {
      const count = doneSteps.size;
      if (progressLabel) progressLabel.textContent = count + ' / ' + ${totalSteps};
      if (progressFill) progressFill.style.width = (${totalSteps} > 0 ? Math.round((count / ${totalSteps}) * 100) : 0) + '%';
      checkboxes.forEach((cb) => {
        const idx = Number(cb.dataset.stepIdx);
        cb.checked = doneSteps.has(idx);
      });
      navLinks.forEach((a) => {
        const idx = Number(a.dataset.stepIdx);
        a.classList.toggle('done', doneSteps.has(idx));
      });
    }
    syncProgress();
    checkboxes.forEach((cb) => {
      cb.addEventListener('change', () => {
        const idx = Number(cb.dataset.stepIdx);
        if (cb.checked) doneSteps.add(idx); else doneSteps.delete(idx);
        try { localStorage.setItem('aegis_codelab_done', JSON.stringify(Array.from(doneSteps))); } catch {}
        syncProgress();
      });
    });

    function setActiveStepById(id) {
      navLinks.forEach((a) => {
        const active = a.getAttribute('href') === '#' + id;
        a.classList.toggle('active', active);
        if (active) a.setAttribute('aria-current', 'step');
        else a.removeAttribute('aria-current');
      });
    }
    navLinks.forEach((a) => {
      a.addEventListener('click', () => {
        const href = a.getAttribute('href') || '';
        if (href.startsWith('#')) {
          clickLockUntil = Date.now() + 300;
          setActiveStepById(href.slice(1));
        }
        setDrawerOpen(false);
      });
    });
    window.addEventListener('hashchange', () => {
      const id = window.location.hash.replace(/^#/, '');
      if (id) setActiveStepById(id);
    });
    window.addEventListener('scroll', () => {
      if (Date.now() < clickLockUntil) return;
      if (window.innerHeight + window.scrollY >= document.documentElement.scrollHeight - 4 && sections.length > 0) {
        setActiveStepById(sections[sections.length - 1].id);
        return;
      }
      let curId = sections[0]?.id || 'step-1';
      for (const s of sections) {
        if (s.getBoundingClientRect().top <= 120) curId = s.id;
      }
      setActiveStepById(curId);
    }, { passive: true });
  </script>
</body>
</html>`;
}

function main() {
  const npmBin = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';

  execFileSync(npmBin, ['run', 'sync:data'], { cwd: ROOT, stdio: 'inherit' });
  fs.rmSync(DOCS_DIR, { recursive: true, force: true });
  execFileSync(npxBin, ['vite', 'build', '--outDir', '../docs', '--base', './'], {
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, VITE_STATIC_PAGES: '1' },
  });

  fs.mkdirSync(path.dirname(CODELAB_OUT), { recursive: true });
  fs.writeFileSync(CODELAB_OUT, buildCodelabHtml(), 'utf8');
  fs.writeFileSync(path.join(DOCS_DIR, '.nojekyll'), '', 'utf8');

  console.log('[PASS] Built static GitHub Pages bundle in docs/ + docs/codelab/index.html');
}

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) {
  main();
}
