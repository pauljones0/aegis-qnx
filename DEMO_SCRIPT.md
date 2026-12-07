# AegisQNX demo script

**Runtime 02:18 · Five chapters · Paul Jones (@pauljones0)**

## One-line pitch

AegisQNX lets QNX engineers trace an emergency braking fault from a 3D replay to the exact IPC or kernel event.

## Table pitch

Infotainment and emergency braking can share a chip. In Chaos Storm, one C11 architecture collides. The five-ECU architecture stops 12.76 meters short in the same QNX 8.0.0 guest. AegisQNX shows both cars and the causal packet on the same screen.

## Broadcast rundown

| Time | Screen direction | Evidence to read |
| --- | --- | --- |
| 00:00 to 00:24 | Open the continuous dual highway, cut to Wheel & Brake Detail at Chaos Storm T26, then advance Judge Tour from 1/5 to 2/5. | Cobalt twilight, 180-ray LiDAR, cross-drilled rotors and AEB calipers. |
| 00:24 to 00:52 | Show verified Rogue Motor. In split Policy Sandbox, turn off **Omit aegis/motor_write from aegis_ivi_t**, play the trial, use **Restore Secure**, then return to the native stop. | `EPERM`, 12.65 m capture, allow-list addition, privilege verdict, 35 mph isolated and 73 mph monolithic simulated impacts. |
| 00:52 to 01:20 | Play Chaos Storm with X-Ray open and pause on the stopped vehicle. Cut to Scheduler & EV Curves and scrub the capture. | Sky-docked ECU cards, 35 ms watchdog hold, two restarts, 12.76 m stop, 7 demotions and 7 replenishments. |
| 01:20 to 01:51 | Filter Fused with `err == EPERM \|\| err == ESRCH \|\| op contains SHM_OPEN`, select the denied handle and a hex field, and open AI Forensics. Click the scheduling citation, then import the generic fixture. | 50,661 Fused packets, 118,415 raw events, #2385 · T7, #470 · T5, 34 processes before import, `sensor_hub` and `nav_daemon` afterward. |
| 01:51 to 02:18 | Hold the unscrolled three-column Target & Proof, show a live QNX guest, jump to codelab step 3, then hold the studio end card. | `policy id:e98c034c (immutable)`, 14 hashes, both build targets, links to cockpit and codelab. |

## Spoken narration

Read the blocks verbatim. Leave 1.8 seconds at the end of each chapter. The timed source is [demo-chapters.json](./assets/demo-chapters.json), with [English captions](./assets/aegis-qnx-demo.vtt) and a [teleprompter](./assets/teleprompter.html). Pronounce E-PERM as “ee-perm,” E-S-R-C-H letter by letter, and QNX as “cue-en-ex.”

### 00:00 to 00:24 · When infotainment shares a chip with braking

Infotainment and emergency braking can share a chip. What happens if infotainment fails during a cut-in? AegisQNX puts that failure on screen. On the left, one process drives the car. On the right, five isolated controllers run on QNX. Follow the LiDAR sweep, inspect the brakes, then open Judge Tour.

### 00:24 to 00:52 · One missing permission changes the outcome

In the recorded motor fault, the single process obeys the bad torque request and collides. The isolated motor returns E-PERM, and the car stops twelve point six five meters short. Turn off motor protection in the browser. The permission appears in the diff. The isolated car hits at thirty-five, and the monolithic reference at seventy-three. Restore the rule.

### 00:52 to 01:20 · Five controllers contain a compound fault

Chaos Storm combines process crashes, blocked requests, and a CPU flood. In X-Ray, the watchdogs hold braking and cut torque while Guardian restarts LiDAR and Planner. The isolated car stops twelve point seven six meters short. In Scheduler and EV Curves, follow the brake and torque traces. Seven budget demotions lower infotainment priority. Seven replenishments raise it again.

### 01:20 to 01:51 · From one rejected request to the exact packet

Fused combines kernel events with C wire taps. Filter for E-PERM or E-S-R-C-H and select a field to highlight its bytes. AI Forensics cites packet twenty-three eighty-five at tick seven for the first demotion, and packet four seventy at tick five for the first replenishment. Thirty-four processes come from this capture. Try the synthetic generic trace and discover a new topology.

### 01:51 to 02:18 · Verify the target and rebuild the evidence

Target and Proof shows the immutable policy, both build targets, and fourteen capture checksums. The cockpit also attaches to a live QNX guest. The six-step codelab shows how to build that image and inspect the same events with the command line or desktop Wireshark. Open AegisQNX and follow a fault from the road to the packet.

## Playback, recording and backup

- Use the [1080p master](./assets/aegis-qnx-demo.mp4) for silent review with the selectable English track. The [Chaos Storm GIF](./assets/aegis-qnx-demo.gif) is the short fallback.
- To rebuild with the native-target insert, start `npm run live` in a separate shell and run `AEGIS_DEMO_LIVE_URL=http://127.0.0.1:4173 npm run build:video`. Without a live bridge, that beat uses the verified Target & Proof view.
- For voiceover, record one take per chapter, align each take to its start time, and export a single track padded through 02:18. The existing `scripts/mux-voiceover.sh` accepts the track and a destination MP4. Keep the VTT for the upload.
- If live attach drops during judging, open the [verified Chaos Storm replay](https://pauljones0.github.io/aegis-qnx/?scenario=chaos_storm&tick=75&paused=1) or the [Target & Proof gallery image](./assets/gallery/05-codelab-wireshark-cli.png). The guest capture keeps the outcome and packet walkthrough available offline.

## Judge Q&A

**What ran on QNX?** Seven C11 binaries built with SDP 8.0. The x86_64 QEMU guest ran both architectures and produced the native `.kev` and JSONL scenario captures. The aarch64le target was compile-checked.

**What does the what-if demonstrate?** The browser runs the changed policy model through shared EV physics. The verified Rogue Motor run separately shows the shipped QNX resource manager returning `EPERM`.

**Can I use it without my own vehicle build?** Yes. Import a QNX `.kev` or use the labeled synthetic generic fixture to see topology discovery and packet citations.
