# Design Tokens — AegisQNX (FSD-Style Vector Safety Cockpit)

## Aesthetic Statement
Industrial safety-critical dark telemetry meets production ADAS vector perception: razor-sharp dark slate canvases with glowing cyan-teal drive corridors, glowing 480-point 3D LiDAR point clouds, high-contrast amber recovery states, and unmistakable crimson fault alerts. Signature visual detail: synchronized split-screen 3D vector roadbeds paired with live IPC packet flow strips and QNX kernel process telemetry (`PID · UID · Prio · State`) docked cleanly below.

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
