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

function renderInline(md) {
  let out = escapeHtml(md);
  out = out.replace(/`([^`]+)`/g, '<code>$1</code>');
  out = out.replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>');
  out = out.replace(/\[([^\]]+)\]\(([^)]+)\)/g, '<a href="$2">$1</a>');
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
  const stepsHtml = steps
    .map(
      (st, idx) => `
      <section class="step-card" id="step-${idx + 1}" data-step="${idx}">
        <div class="step-head">
          <span class="step-num">${idx + 1}</span>
          <h2>${escapeHtml(st.title)}</h2>
          <span class="step-dur">Duration ${escapeHtml(st.duration)}</span>
        </div>
        ${st.blocks
          .map((b) => {
            if (b.type === 'code') {
              return `<div class="code-wrap"><div class="code-top"><span>${escapeHtml(b.lang)}</span><button class="copy-btn" onclick="copyCode(this)">Copy</button></div><pre><code>${escapeHtml(b.text)}</code></pre></div>`;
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
      </section>`,
    )
    .join('\n');

  const navHtml = steps
    .map(
      (st, idx) =>
        `<a class="nav-step ${idx === 0 ? 'active' : ''}" href="#step-${idx + 1}"><span class="nav-num">${idx + 1}</span><span>${escapeHtml(st.title)}</span></a>`,
    )
    .join('\n');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <link
    rel="icon"
    type="image/svg+xml"
    href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 32 32'%3E%3Crect width='32' height='32' rx='8' fill='%230b0f16'/%3E%3Cpath d='M16 5L26 9.5v7c0 5.6-4.2 9.8-10 11.5C10.2 26.3 6 22.1 6 16.5v-7L16 5z' fill='none' stroke='%232dd4bf' stroke-width='2.2'/%3E%3Ccircle cx='16' cy='16' r='3' fill='%232dd4bf'/%3E%3C/svg%3E"
  />
  <title>${escapeHtml(meta.title || 'AegisQNX QNX 8.0 Codelab')}</title>
  <style>
    :root { --bg: #0b0f16; --card: #121822; --ink: #e8eef6; --muted: #93a3b8; --accent: #2dd4bf; --border: rgba(255,255,255,0.1); }
    * { box-sizing: border-box; }
    body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Inter", "Segoe UI", sans-serif; background: var(--bg); color: var(--ink); line-height: 1.55; }
    header { position: sticky; top: 0; z-index: 20; display: flex; align-items: center; justify-content: space-between; gap: 16px; padding: 12px 24px; background: rgba(11,15,22,0.92); backdrop-filter: blur(10px); border-bottom: 1px solid var(--border); }
    .brand { display: flex; align-items: center; gap: 10px; font-weight: 700; font-size: 15px; }
    .pill { display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; border-radius: 999px; background: rgba(45,212,191,0.14); color: var(--accent); text-decoration: none; font-size: 12.5px; font-weight: 600; border: 1px solid rgba(45,212,191,0.35); }
    .layout { max-width: 1200px; margin: 0 auto; display: grid; grid-template-columns: 280px 1fr; gap: 24px; padding: 24px; }
    aside { position: sticky; top: 72px; align-self: start; background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 12px; }
    .nav-step { display: flex; align-items: center; gap: 10px; padding: 8px 10px; border-radius: 8px; color: var(--muted); text-decoration: none; font-size: 13px; margin-bottom: 4px; }
    .nav-step:hover, .nav-step.active { background: rgba(45,212,191,0.12); color: var(--ink); }
    .nav-num, .step-num { width: 22px; height: 22px; border-radius: 999px; display: inline-grid; place-items: center; background: rgba(45,212,191,0.18); color: var(--accent); font-size: 11px; font-weight: 700; flex-shrink: 0; }
    .hero { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 20px 24px; margin-bottom: 18px; }
    .hero h1 { margin: 0 0 8px; font-size: 24px; }
    .hero-meta { color: var(--muted); font-size: 12.5px; }
    .step-card { background: var(--card); border: 1px solid var(--border); border-radius: 12px; padding: 20px 24px; margin-bottom: 18px; scroll-margin-top: 72px; }
    .step-head { display: flex; align-items: center; gap: 10px; margin-bottom: 12px; border-bottom: 1px solid var(--border); padding-bottom: 10px; }
    .step-head h2 { margin: 0; font-size: 18px; flex: 1; }
    .step-dur { color: var(--muted); font-size: 12px; font-family: monospace; }
    .code-wrap { margin: 12px 0; border-radius: 8px; overflow: hidden; border: 1px solid var(--border); background: #070a0f; }
    .code-top { display: flex; justify-content: space-between; align-items: center; padding: 5px 12px; background: rgba(255,255,255,0.04); font-size: 11px; font-family: monospace; color: var(--muted); }
    .copy-btn { background: transparent; border: 1px solid var(--border); color: var(--ink); padding: 2px 8px; border-radius: 4px; cursor: pointer; font-size: 11px; }
    pre { margin: 0; padding: 12px; overflow-x: auto; font-size: 12px; font-family: "JetBrains Mono", ui-monospace, monospace; }
    code { font-family: "JetBrains Mono", ui-monospace, monospace; background: rgba(255,255,255,0.08); padding: 1px 5px; border-radius: 4px; font-size: 0.9em; }
    pre code { background: transparent; padding: 0; }
    .callout { margin: 12px 0; padding: 12px 14px; border-left: 3px solid var(--accent); background: rgba(45,212,191,0.09); border-radius: 6px; font-size: 13.5px; }
    a { color: var(--accent); }
    @media (max-width: 860px) { .layout { grid-template-columns: 1fr; } aside { position: static; } }
  </style>
</head>
<body>
  <header>
    <div class="brand">QNX 8.0 Official Codelab · AegisQNX</div>
    <a class="pill" href="../index.html">Launch Live 3D Cockpit →</a>
  </header>
  <div class="layout">
    <aside>
      ${navHtml}
    </aside>
    <main>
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
    let clickLockUntil = 0;
    function setActiveStepById(id) {
      navLinks.forEach((a) => a.classList.toggle('active', a.getAttribute('href') === '#' + id));
    }
    navLinks.forEach((a) => {
      a.addEventListener('click', () => {
        const href = a.getAttribute('href') || '';
        if (href.startsWith('#')) {
          clickLockUntil = Date.now() + 300;
          setActiveStepById(href.slice(1));
        }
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

main();
