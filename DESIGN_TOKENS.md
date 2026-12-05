# Design Tokens — AegisQNX (FSD v15 × Safety-Critical Telemetry Cockpit)

## Aesthetic Statement
Industrial safety-critical dark telemetry meets Tesla FSD v15 vector perception: razor-sharp dark slate canvases with glowing cyan-teal drive corridors, high-contrast amber recovery states, and unmistakable crimson fault alerts. Signature visual detail: synchronized split-screen 3D vector roadbeds where each vehicle mirrors live QNX kernel process pills (`PID · Prio · State`) hovering cleanly beside the chassis.

## Color System
- Background (`--bg-canvas`): `#070B10`
- Primary Surface (`--bg-panel`): `#0F1620`
- Elevated Card (`--bg-elevated`): `#141F2D`
- Hairline Border (`--border-subtle`): `#1E2C3D`
- Primary Ink (`--text-primary`): `#F1F5F9`
- Muted Ink (`--text-muted`): `#8CA3BA`
- Nominal Corridor / Safe AEB (`--accent-nominal`): `#00E5C8`
- Microkernel IPC / LiDAR (`--accent-ipc`): `#38BDF8`
- Guardian Respawn / Warning (`--accent-warn`): `#F59E0B`
- Fault / Collision (`--accent-fault`): `#EF4444`

## Typography & Layout
- Display & Body Font: `'Space Grotesk', 'Liberation Sans', system-ui, sans-serif`
- Telemetry & PID Monospace Font: `'JetBrains Mono', 'Liberation Mono', ui-monospace, monospace`
- Corner Radius: `10px` panels, `6px` badges, `999px` status pills
- Base Spacing Unit: `8px`
- Motion Language: 60fps smooth vehicle longitudinal/lateral interpolation + crisp `180ms` fault/respawn state flashes; zero decorative particle clutter.
