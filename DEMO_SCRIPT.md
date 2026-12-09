# AegisQNX demo script

**Launch film 01:57.97 · 16 beats · five chapters · Paul Jones (@pauljones0)**

The film is built voice first. The checked-in master is voiced with ElevenLabs `Eleven v4` (`Liam - Energetic, Social Media Creator`) supplied via `AEGIS_VOICE_DIR`. [demo-beats.json](./assets/demo-beats.json) holds the narration and the measured timing of every beat; [demo-chapters.json](./assets/demo-chapters.json), the [English captions](./assets/aegis-qnx-demo.vtt) and the [teleprompter](./assets/teleprompter.html) are regenerated from the same numbers by `npm run build:video`.

## One-liner

AegisQNX shows whether the brakes survive when the touchscreen crashes, then follows the answer from the road to the exact QNX kernel packet.

## Short pitch

Your touchscreen and your emergency brakes can share one computer. In the verified Chaos Storm capture, the car that runs everything in one program crashes. The car built from five isolated parts stops 12.76 meters short in the same QNX 8.0.0 guest. AegisQNX puts both cars and the refused packet on one screen.

## Shot list (real cockpit, filmed frame by frame)

| Time | Beat | On screen (cursor, camera, evidence) |
| --- | --- | --- |
| 00:00 | 01 Same bug, two cars | Cursor enters and presses **Play** on Chaos Storm. Slow push-in. Left car crashes (thud, **CRASHED** badge); right car stops (chime, **12.76 m to spare**). Bezel caption: *Same bug. Two outcomes.* |
| 00:08 | 02 One big program | Spring zoom into the crashed left lane; cursor rests on **KILLED (sig=9)**; badge **1 bug · took down the whole car**. |
| 00:16 | 03 Five locked rooms | Pull back, cursor clicks **X-Ray**; camera lands on the five sandbox cards and the cursor sweeps sensors → planner → motor → brakes → touchscreen. |
| 00:25 | 04 The key list | Cut-the-curve into **Policy Sandbox**. Badge **NO KEY · touchscreen → motor** beside the chapter marker. |
| 00:31 | 05 One line changes | Click flips the switch; camera to the allow-list diff (**+1 line**); cursor presses **Test Policy in Live Sandbox**. |
| 00:36 | 06 Simulated replay | Both lanes stay on screen through the collision snap, QNX shockwave/shake, `COLLIDED (POLICY WEAKENED)` and `Hijacked +350`; the camera then moves to the outcome table: **35 mph** (QNX lane, key handed over) and **73 mph** (single-program car). Browser prediction, labeled as such. |
| 00:43 | 07 Key taken back | Cursor presses **Restore Secure**; bezel shows **DENIED** while the table reads `EPERM · 0 N·m TORQUE_CUT` with a confirm chime. |
| 00:49 | 08 A really bad day | Cut to Chaos Storm in X-Ray; cursor presses **Play**; camera holds the five cards together as they flip to *Restarted*, *Motor EPERM*, *Blocked EPERM*, *SPORADIC p2*. |
| 00:58 | 09 Lifeguards | Camera to the stopped car and its telemetry rail: **AEB 100%**, **0 N·m**, **2 restarts**. |
| 01:05 | 10 Time budget | Cut to **Scheduler & EV Curves**; cursor presses **Play**; zoom on the infotainment row: **10 → 2**, then **2 → 10**. |
| 01:12 | 11 Packet Inspector | Cut to the full Packet Inspector; badge **118,415 kernel events · one run**; cursor clicks the **EPERM / ESRCH** quick filter and its expression appears. |
| 01:20 | 12 The refusal | Click the refused `DCMD_AEGIS_SET_CMD` row (**REFUSED** badge), click `brake_pct`, camera pushes into the highlighted hex bytes. |
| 01:28 | 13 AI Forensics | Cut to **AI Forensics**; click *Why did QNX stop safely?* and **Diagnose**; camera moves down to the causal timeline; click **#14553 · T22** to jump to the packet. |
| 01:36 | 14 Any QNX trace | Back to **AI Forensics**, click **Try generic .kev**; the discovery card switches to **IMPORTED TRACE** (chime) and maps `sensor_hub`, `nav_daemon`, `rogue_app`, `log_sink`, `watchdogd`. |
| 01:43–01:48 | 15a Verified QNX 8 target | **135 frames** in Target & Proof: real QNX 8.0.0 QEMU process table (`pidin -f antWp` and secpol types), `SECPOL IMMUTABLE`, six custom abilities, and 14/14 SHA-256 rows; bezel badge **QNX 8.0.0 · immutable secpol · 14 SHA-256**. Cut-the-curve seam out during the narration breath. |
| 01:48–01:52 | 15b Six-step codelab | **116 frames** cutting into the Dark six-step codelab; cursor clicks step 2, the body scrolls cleanly, and the camera pushes into `./scripts/build-qnx.sh --check-aarch64` with badge **6 steps · free codelab**. |
| 01:52 | 16 AegisQNX | End card: split-screen Chaos Storm replay, wordmark, 12.76 m · 118,415 · 14 count-ups, cockpit and codelab URLs; music swells. |

## Spoken narration

Read each beat verbatim. No acronyms are spoken: the badges carry `EPERM`, `ESRCH`, tick numbers and packet IDs.

### 00:00 · Same bug, two cars

1. Your touchscreen and your emergency brakes can share one computer. If the touchscreen goes haywire mid cut-in, can the car still stop?
2. Same highway, same bug. On the left, one giant program runs the whole car, so one bad app takes everything down.
3. On the right, QNX gives every part its own locked room: sensors, planner, motor, brakes, touchscreen.

### 00:25 · One missing key keeps the car safe

4. Each room has a key list, and the touchscreen holds no key to the motor. Let's simulate handing it one.
5. One line changes in the rulebook, and the cut-in replays.
6. Now even the protected car hits, at thirty-five miles per hour. The single-program car? Seventy-three.
7. Take the key back, and the motor simply refuses the order. Request denied, car safe.

### 00:49 · Lifeguards and time budgets

8. Now a really bad day: two crashes, two forged commands, a hijacked sensor, and a runaway app, all at once.
9. Watchdogs act like lifeguards: they clamp the brakes and cut the motor, while a supervisor restarts whatever crashed.
10. And the runaway app gets a time budget. Burn through it, and it drops to the back of the line until the budget refills.

### 01:12 · From the crash to the exact packet

11. Every decision leaves a receipt. The built-in Packet Inspector logs over a hundred thousand events from a single run.
12. Here's the exact moment the touchscreen tried to forge a brake command, and got refused. Click a field, and its raw bytes light up.
13. Too much detail? AI Forensics explains the root cause in plain English, and every claim links to the packet that proves it.
14. It isn't hard-wired to our demo, either. Load a trace from a different system, and it maps the new processes on its own.

### 01:43 · Real recordings and a six-step codelab

15. The crash and the stop replay real, verified QNX 8 recordings, and a free six-step codelab shows how to rebuild them.
16. AegisQNX. Follow a fault from the road, all the way to the packet.

## Plain-English map

| Said aloud | What it is on QNX | Shown on screen |
| --- | --- | --- |
| locked room | separate process and address space per ECU | X-Ray sandbox cards |
| key list / rulebook | immutable `secpol` type abilities | `aegis/motor_write`, allow-list diff |
| refuses the order | `iofunc_client_info_able()` returns `EPERM` | `EPERM · 0 N·m TORQUE_CUT`, red packet row |
| lifeguards | 35 ms `CLOCK_MONOTONIC` pulse watchdogs | AEB 100%, 0 N·m CUT |
| supervisor restarts | Guardian on `PROCMGR_EVENT_PROCESS_DEATH` | Restarted #1, 2 restarts |
| time budget | native `SCHED_SPORADIC` 8 ms / 50 ms | 10 → 2 and 2 → 10 |
| receipt | `.kev` kernel events fused with C11 wire taps | 118,415 events, hex highlight |

## Rebuilding the film

```bash
npm run build:pages
npm run build:video                                   # edge-tts narration, cached in .run/tts
AEGIS_VOICE_DIR=/path/to/takes npm run build:video    # studio narration: beat-01.mp3 … beat-16.mp3
node scripts/build-demo-video.mjs --skip-capture      # re-mix and re-mux without re-filming
node scripts/build-demo-video.mjs --scene=policy      # preview the weakened-policy sequence
node scripts/build-demo-video.mjs --scene=proof       # preview Beat 15a (135 frames)
node scripts/build-demo-video.mjs --scene=codelab     # preview Beat 15b (116 frames)
```

With `AEGIS_VOICE_DIR`, every beat duration is probed with `ffprobe`; beat starts, frame counts, cursor glides, clicks, spring camera targets, seams, SFX cues, the music ducking envelope, chapters and captions all move with the takes. Record one take per beat with about 0.1 s of room tone at each end.

## Rehearsal checklist

- [ ] Run the teleprompter once with the film muted, once reading live over the cockpit.
- [ ] Pre-open the cockpit, the verified Chaos Storm replay, the Policy Sandbox, AI Forensics, Target & Proof, and codelab step 2.
- [ ] Silence notifications, close unrelated tabs, and check playback and captions on the presentation display.
- [ ] Memorize the opening question and the close, “Follow a fault from the road, all the way to the packet.”
- [ ] Answer Q&A in one sentence first, then open one packet, command output, or fixture as proof.

## Backup plan

- Play the [1080p launch film](./assets/aegis-qnx-demo.mp4) (narrated, -16 LUFS, selectable English subtitle track). The [GIF](./assets/aegis-qnx-demo.gif) is the silent fallback.
- If live attach drops during judging, open the [verified Chaos Storm replay](https://pauljones0.github.io/aegis-qnx/?scenario=chaos_storm&tick=75&paused=1). The guest capture keeps the outcome and packet walkthrough available offline.

## Judge Q&A

**What ran on QNX?** Seven C11 binaries built with SDP 8.0. The x86_64 QEMU guest ran both architectures and produced the native `.kev` and JSONL scenario captures. The aarch64le target was compile-checked.

**What does the what-if demonstrate?** The browser runs the changed policy model through shared EV physics; the 35 mph and 73 mph results are labeled predictions. The verified Rogue Motor run separately shows the shipped QNX resource manager returning `EPERM`.

**Can I use it without my own vehicle build?** Yes. Import a QNX `.kev` or use the labeled synthetic generic fixture to see topology discovery and packet citations.

**What does §4.6(i) limit here?** The comparison reports vehicle outcomes from two C11 application architectures running inside the same QNX 8.0.0 guest. No operating-system benchmarks are published.

**Does it need Wireshark®?** No. The Packet Inspector is built in. `qnxshark` also exports standard `.pcapng`, and an optional extcap plugin and Lua dissector open the same capture in Wireshark®.

---

Wireshark® is a registered trademark of the Wireshark Foundation. AegisQNX is an independent project and is not affiliated with or endorsed by the Wireshark Foundation.
