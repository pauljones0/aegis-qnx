# Design Tokens — AegisQNX (Safety-Critical Dual-Lane ADAS Cockpit)

## Aesthetic Direction
High-precision automotive systems workbench combining dual-lane 3D WebGL highway perception with a real-time QNX Neutrino 8.0 microkernel trace debugger, C11 struct dissector, `SCHED_SPORADIC` CPU timeline, and `.secpol` isolation sandbox.

## Color Tokens (`:root` / `[data-theme='dark']` and `[data-theme='light']`)

### Dark Theme (Studio Slate)
- Canvas (`--bg-canvas`): `#0d1015`
- Panels (`--panel-solid` / `--panel-card`): `#11151c` / `#161b24`
- Glass overlays (`--glass-bg` / `--glass-strong`): `rgba(16, 20, 26, 0.78)` / `rgba(20, 25, 33, 0.94)`
- Borders (`--border-hair` / `--border-strong`): `rgba(255, 255, 255, 0.10)` / `rgba(255, 255, 255, 0.18)`
- Ink (`--ink-primary` / `--ink-secondary` / `--ink-muted`): `#eef2f7` / `#b4c0cf` / `#94a3b8`
- Accents: Teal `#2dd4bf` (`--accent-teal`), Amber `#fbbf24` (`--accent-amber`), Coral `#f87171` (`--accent-coral`)
- Focus ring (`--focus-ring`): `#38bdf8`
- Scheduler / EV curves (`--sched-*`): `#38bdf8` ready, `#14b8a6` recv, `#22c55e` reply, `#64748b` sleep, `#f59e0b` mutex/hazard, `#f87171` fault/mono, `#2dd4bf` QNX AEB

### Light Theme (Daylight Lab)
- Canvas (`--bg-canvas`): `#dce2ea`
- Panels (`--panel-solid` / `--panel-card`): `#f1f5f9` / `#ffffff`
- Borders (`--border-hair` / `--border-strong`): `rgba(15, 23, 42, 0.12)` / `rgba(15, 23, 42, 0.22)`
- Ink (`--ink-primary` / `--ink-secondary` / `--ink-muted`): `#0f172a` / `#334155` / `#475569`
- Accents (WCAG AA on light): Teal `#0d5c56`, Amber `#9a3412`, Coral `#b91c1c`, Sky `#075985`, Green diff `#166534` / `#14532d` (`#ffffff` text on `#b91c1c` / `#9a3412` badges & CTAs `>= 6.47:1`; `#ffffff` pill background on selected/severity light dissector rows and light X-Ray `.sb-status` cards; `#0d5c56` Codelab parity)
- Focus ring (`--focus-ring`): `#0369a1`
- Scheduler / EV curves (`--sched-*`): darkened `#0284c7`, `#0f766e`, `#15803d`, `#64748b`, `#b45309`, `#b91c1c`

## Z-Index Layers
- `2`: Sticky table headers
- `5`: Sticky IPC swimlane column headers
- `8–16`: Command deck (`8`), split divider (`15`), pane corner tags (`16`)
- `20–26`: X-Ray overlay (`20`), narrative strip (`21`), bottom telemetry rails (`22`), canvas drag targets (`25`), WebGL recovery alert (`26`)
- `30–45`: Top header & bottom scrubber (`30`), CLI toast (`35`), camera/CLI hints menus (`40`), fault overflow menu (`45`)
- `60–100`: Filter autocomplete (`60`), Judge Tour spotlight (`70`), Diff/Stream modals (`90`), Packet context menu (`100`)
- `200`: Keyboard skip links

## Accessibility, Motion & Responsive Breakpoints
- Keyboard focus: global `:focus-visible { outline: 2px solid var(--focus-ring); outline-offset: 2px; }` (zero bare `outline: none` suppression).
- Reduced motion: `@media (prefers-reduced-motion: reduce)` collapses transitions and animations.
- Scrollbars: thin themed scrollbars in both Dark and Light (`scrollbar-width: thin` + `::-webkit-scrollbar*`).
- Breakpoints: `<= 1640px` compact fault labels, `<= 1480px` command deck overflow menu, `<= 1360px` hide `.rail-ecus` pills to prevent `1280px`/`1024px` telemetry clipping, `<= 1320px` icon utilities & tighter dissector columns, `<= 1180px` wrapped header transport row (preventing timeline vs utility collisions at `1024px`), `<= 900px` single-column Proof/Copilot/Sandbox/X-Ray, `<= 768px` & `<= 480px` stacked 3-pane debugger + compact telemetry rails with zero viewport clipping at `390px`.
