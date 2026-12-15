# AegisQNX — ready-to-paste Devpost answers

This is the complete answer sheet for submission 1342555. Paste the answer under each field label. Do not submit until the public YouTube URL has replaced the placeholder in Step 2 Q5.

## Step 1 — Project overview

### Q1 · Project name — 43 / 60 characters

```text
AegisQNX — QNX 8.0 Fault-Isolation Debugger
```

### Q2 · Elevator pitch — 137 / 200 characters

```text
See whether emergency braking survives an infotainment fault, then follow the answer from a 3D QNX 8.0 replay to the exact kernel packet.
```

### Q3 · Thumbnail

Upload [assets/devpost-thumbnail.png](./assets/devpost-thumbnail.png).

- PNG, **1500 × 1000**, exact **3:2** ratio.
- **0.82 MiB**, below both the 5 MB form limit and the 2 MB production target.
- Fresh crash-versus-stop frame with the text `SAME BUG. ONE CAR STOPS.`, `CRASHED · ONE SHARED PROGRAM`, `12.76 m · SAFE STOP · QNX 8.0`, and the AegisQNX pill.

## Step 2 — Project details

### Q1 · About the project

````markdown
## Inspiration

**Could emergency braking still stop the car if infotainment failed on the same chip?** In a consolidated software-defined vehicle, infotainment and emergency braking can share a computer. Diagnosing whether a fault crossed that boundary normally means reconciling process logs, kernel traces, and vehicle state in separate tools.

I built AegisQNX so I could start with the stopped car, follow the exact packet that explains it, and test each ISO 26262 Freedom From Interference axis on one screen. I registered and built this project individually; my registration category is **Developer Tooling & Host Tools**.

## What it does

**Follow a fault from the road to the packet.** In the verified Chaos Storm recording, the monolithic single-process car collides with zero clearance. The car backed by five isolated controllers stops **12.76 m** short. Both C11 application architectures execute in the same QNX 8.0.0 guest.

- **Drive it yourself.** Press W or an arrow key on the live site to take the wheel of both cars at once and weave through traffic. After eight seconds a random software fault hits. The single-process car's one program goes down, so your steering and brakes stop reaching its wheels; the QNX car loses only one isolated part, so you keep control and its watchdogs help you stop. Crashing into traffic counts, so you can still wreck the QNX car yourself. This mode is a browser simulation calibrated from the recordings.
- Scrub the 3D replay and its synchronized Kernel & IPC Packet Inspector from T1 through T75.
- Filter **50,661 Fused Chaos Storm packets**, click a decoded field to highlight its bytes, and reopen packet citations from AI Forensics.
- Turn off **Omit aegis/motor_write from aegis_ivi_t** in Policy Sandbox. The allow-list diff flips, the weakened QNX lane shows `COLLIDED (POLICY WEAKENED)` and `Hijacked +350`, and the calibrated browser predicts **35 mph** versus **73 mph** impacts. Restore the rule to recover the denial.
- Import another QNX `.kev` file to discover process names and IPC edges without scenario-specific configuration.
- Inspect, diagnose, attach, or convert traces with the standalone `qnxshark` CLI. Standard `.pcapng` export, an extcap plugin, and a Lua dissector also support Wireshark® workflows.

The result is a complete debugging product rather than a road animation: the road, packet bytes, scheduler transitions, policy counterfactual, build provenance, and six-step codelab all lead back to checkable evidence.

## How I built it

**Native QNX target.** I build seven C11 binaries with `qcc -std=c11 -D_QNX_SOURCE -Wall -Wextra -Werror`: five ECU processes, Guardian, and the monolithic reference. `qcc -Vgcc_ntox86_64` targets the x86_64 QEMU guest; `qcc -Vgcc_ntoaarch64le` performs the Raspberry Pi 5 architecture compile check.

- `secpolcompile` compiles the seven-type policy, and `mkqnximage --type=qemu --secpol=secure` embeds it in the secure image. Six custom abilities gate actuator writes, LiDAR access, and status calls.
- Resource managers use Neutrino IPC and `iofunc_client_info_able()` to reject unauthorized requests. Brake and Motor use 35 ms monotonic pulse watchdogs. Guardian receives process-death pulses and respawns failed servers.
- The current LiDAR ABI stores 180 rays in a **1,488 B** `aegis_pointcloud_t` object. A C11 seqlock protects consistent snapshots, and Planner receives a Planner-PID-scoped read-only handle.
- Native `SCHED_SPORADIC` supplies an 8 ms / 50 ms Infotainment CPU budget, paired with `_NTO_CHF_FIXED_PRIORITY` channels for Brake (`qnx/aegis_brake.c:354`), Motor (`qnx/aegis_motor.c:347`), and LiDAR (`qnx/aegis_lidar.c:338`), and fixed-priority scheduling (priority 14) for Planner (`qnx/aegis_planner.c:123`).

**Host tools and design.** Node.js serves live and recorded evidence; TypeScript, React, and Three.js present the docked cockpit. A Web Worker parses large traces off the main thread. The Fused view aligns native `.kev` events with C11 wire taps. Offline deterministic AI Forensics produces cited explanations and patch suggestions without sending the trace to a model; an optional bring-your-own-key assistant uses the same trace context only when explicitly configured.

**Evidence provenance.** The 14 checked-in capture files and [SPIKE_LOG.md](https://github.com/pauljones0/aegis-qnx/blob/main/SPIKE_LOG.md) record **`policy id:e98c034c (immutable)`**. Rebuilding the current hardened [qnx/aegis.secpol](https://github.com/pauljones0/aegis-qnx/blob/main/qnx/aegis.secpol) produces **`policy id:a550b69f (immutable)`**. These IDs are intentionally different because `secpolcompile` hashes policy contents per build; I do not present a rebuilt policy ID as the ID of the checked-in captures.

## Challenges I ran into

The free QNX Everywhere SDP 8.0 installation did not include the commercial Adaptive Partitioning headers or tooling. I implemented the temporal-containment case with native `SCHED_SPORADIC` and `_NTO_CHF_FIXED_PRIORITY` instead of claiming an unavailable feature.

A priority increase also looked like a failure until I separated the two scheduler operations. The Fused ledger distinguishes seven budget-exhaustion demotions (first **#2385 · T7**) from seven replenishments (first **#470 · T5**). Keeping missing fast-mode priority observations visible was equally important: inferred data is never presented as a kernel measurement.

Finally, a visually plausible stop was not enough. I linked every causal claim to a packet, retained the native JSONL and `.kev` pairs, and added a 14-file SHA-256 manifest so I could independently recheck the evidence.

## Accomplishments I'm proud of

- **Working native implementation:** seven C11 binaries execute on QNX 8.0.0, with seven confined process types and six custom abilities.
- **Auditable vehicle outcome:** Chaos Storm contains **118,415** raw kernel events and **50,661** Fused packets. Rogue Motor separately records `EPERM`, a **12.65 m** native stop margin, and a **30.50 m/s** monolithic peak before collision.
- **Useful counterfactual design:** Policy Sandbox connects one allow-list change to the diff, privilege verdict, compromised 3D collision, and outcome table while labeling the 35 mph / 73 mph results as browser predictions.
- **Interoperability:** the built-in inspector needs no external application. `qnxshark`, PCAPNG USER0, extcap, and Lua make the same evidence portable.
- **Reproducibility and learning:** the hosted cockpit, 14 verified files, explicit capture/rebuild policy-ID distinction, and free six-step codelab give a reviewer a practical path from a recorded fault to a fresh QNX build.

## What I learned

A useful safety explanation needs provenance, not just a plausible narrative. Packet numbers alone are unstable across sources and runs, so I learned to retain the source, tick, and capture hash with every citation.

I also learned that missing measurements need their own state. The workbench reports unrecorded priorities instead of silently filling them, preserves device paths as IPC endpoints rather than counting them as processes, and distinguishes a replenishment from a budget-exhaustion event.

## What's next

1. Boot the aarch64le build on a Raspberry Pi 5, verify its immutable policy, and record a new Chaos Storm capture pair.
2. Import two independently captured QNX workloads and compare discovered topology and packet citations with `traceprinter` output.
3. Attach capture-digest and cited-packet regression reports to CI, covering vehicle clearance, privilege rejections, and scheduler transitions.
````

### Q2 · Built with — exactly 25 tags

Paste these tags individually. The list intentionally uses `pcapng` and `lua`, not a `Wireshark` tag.

```text
QNX 8.0
QNX SDP 8.0
C11
qcc
QEMU
secpol
tracelogger
qconn
Node.js
TypeScript
React
Three.js
Vite
WebSocket
pcapng
lua
extcap
FFmpeg
Chromium DevTools Protocol
ElevenLabs
edge-tts
NumPy
aarch64le
ISO 26262
GitHub Pages
```

### Q3 · Try it out URLs

```text
https://pauljones0.github.io/aegis-qnx/
https://pauljones0.github.io/aegis-qnx/codelab/
https://github.com/pauljones0/aegis-qnx
```

### Q4 · Image gallery — upload in this order

| # | File | Ready-to-paste caption |
| --- | --- | --- |
| 01 | [01-hero-cockpit.png](./assets/gallery/01-hero-cockpit.png) | Two C11 architectures share one highway: the five-ECU QNX 8.0 car stops 12.76 m short while the single-process car collides. The docked view shows 50,661 Fused packets beneath the 3D replay. |
| 02 | [02-fused-wireshark-dissector.png](./assets/gallery/02-fused-wireshark-dissector.png) | The built-in Packet Inspector correlates C11 wire taps with native `.kev` events. Filter `EPERM` and `ESRCH`, select a packet, and inspect its decoded fields and exact bytes. |
| 03 | [03-chaos-storm-xray-sched.png](./assets/gallery/03-chaos-storm-xray-sched.png) | Five isolated ECUs above synchronized scheduler and EV curves: 35 ms watchdogs, torque cut, process-death recovery, and native `SCHED_SPORADIC` 10 → 2 budget demotion. |
| 04 | [04-ai-forensics-copilot.png](./assets/gallery/04-ai-forensics-copilot.png) | Offline deterministic AI Forensics builds a cited causal chain across 118,415 kernel events, with an ISO 26262 FFI scorecard and copyable secpol/C11 remediation patches. |
| 05 | [05-codelab-wireshark-cli.png](./assets/gallery/05-codelab-wireshark-cli.png) | Target & Proof: real guest process types, six custom abilities, immutable capture policy `e98c034c`, and 14/14 SHA-256-verified capture files. `qnxshark`, PCAPNG, and Lua extend the workflow to Wireshark®. |
| 06 | [06-policy-sandbox-weakened.png](./assets/gallery/06-policy-sandbox-weakened.png) | Browser what-if with `Omit aegis/motor_write from aegis_ivi_t` disabled: `COLLIDED (POLICY WEAKENED)`, `Hijacked +350`, the allow-list diff, and predicted 35 mph versus 73 mph impacts. |
| 07 | [07-codelab-six-steps.png](./assets/gallery/07-codelab-six-steps.png) | The free six-step QNX 8.0 codelab opened to Step 2: build seven C11 targets for x86_64 QEMU and compile-check aarch64le with `./scripts/build-qnx.sh --check-aarch64`. |

Every image is **1920 × 1080** and below **5 MB**.

### Q5 · Demo video URL

```text
PASTE THE PUBLIC YOUTUBE URL HERE BEFORE SUBMITTING
```

Upload guide:

1. Upload [assets/aegis-qnx-demo.mp4](./assets/aegis-qnx-demo.mp4) to YouTube. It is **117.97 seconds (01:57.97)**, **1920 × 1080**, **30 fps**, H.264/AAC, **53.20 MiB**, with a selectable English subtitle stream.
2. Set visibility to **Public**. Private and Unlisted do not satisfy the form instructions.
3. Upload [assets/youtube-thumbnail.png](./assets/youtube-thumbnail.png) as the custom thumbnail (**1280 × 720**, **0.57 MiB**).
4. Upload [assets/aegis-qnx-demo.vtt](./assets/aegis-qnx-demo.vtt) as English subtitles and verify the first caption begins after the opening question starts.
5. Play the public video in a signed-out browser. Confirm the crash-versus-stop opening, weakened-policy collision at **00:36–00:43**, Target & Proof at **01:43–01:48**, Codelab Step 2 at **01:48–01:52**, and end card at **01:52–01:58**.
6. Paste the resulting `https://www.youtube.com/watch?v=…` URL into Q5. Do not submit with the placeholder above.

## Step 3 — Additional info

### Q1 · Submitter Type

```text
Individual
```

### Q2 · Submitter Country of Residence

```text
Canada
```

Select only Canada.

### Q3 · Organization name

Leave blank.

### Q4 · Is the project new or did it exist before November 2, 2026?

```text
New
```

### Q5 · If it existed before, explain the prior state and changes

```text
N/A
```

### Q6 · Category

```text
Developer Tooling & Host Tools
```

### Q7 · Public code repository URL

```text
https://github.com/pauljones0/aegis-qnx
```

The repository includes the [MIT License](./LICENSE), native target source, host tools, captures, and build/run instructions.

### Q8 · Build and run instructions

#### Prerequisites

- **QNX SDP 8.0 / QNX Everywhere 8.0.0**, installed at `$HOME/qnx800`.
- **QEMU** for the x86_64 target; a Raspberry Pi 5 is optional and is compile-checked as **aarch64le**, not claimed as executed hardware.
- **Node.js 20 or later**, npm, and **Python 3**.
- A Linux host for the supplied shell commands and `mkqnximage` workflow.

#### Clone and install host dependencies

```bash
git clone https://github.com/pauljones0/aegis-qnx.git
cd aegis-qnx
npm ci
```

#### Build the QNX target and both architectures

```bash
source "$HOME/qnx800/qnxsdp-env.sh"
./scripts/build-qnx.sh --check-aarch64
```

`scripts/build-qnx.sh` performs the following:

1. Builds all seven C11 binaries for **x86_64 QEMU** with `qcc -Vgcc_ntox86_64`.
2. Builds the same binaries for **aarch64le / Raspberry Pi 5** with `qcc -Vgcc_ntoaarch64le`.
3. Uses the common flags `-std=c11 -D_QNX_SOURCE -O2 -Wall -Wextra -Werror` plus the hardening flags in `qnx/Makefile`.
4. Runs `secpolcompile -o .run/aegis-secpol.bin qnx/aegis.secpol`.
5. Runs `mkqnximage --type=qemu --arch=x86_64 --secpol=secure --policy=qnx/aegis.secpol` with `procnto-smp-instr`, `tracelogger`, and `qconn` included in the disposable image.

#### Run the live QNX 8.0.0 guest and cockpit

```bash
npm run build
npm run live
```

Open `http://127.0.0.1:4173` and confirm **Live QNX 8.0**. The bridge boots a disposable QEMU guest; it does not modify a golden image. Target & Proof supports local QEMU/Guardian TCP on port 9101, `qconn` on port 8000, and SSH `tracelogger` retrieval.

#### Run offline from the verified captures

```bash
npm run build
npm start
```

Open `http://127.0.0.1:4173`, choose **Chaos Storm**, and select **Fused**. The hosted equivalents are:

- Cockpit: https://pauljones0.github.io/aegis-qnx/
- Six-step codelab: https://pauljones0.github.io/aegis-qnx/codelab/

#### Inspect, convert, diagnose, or attach from the CLI

```bash
node bin/qnxshark.mjs inspect captures/chaos_storm.kev --filter "err == EPERM || err == ESRCH"
node bin/qnxshark.mjs convert captures/chaos_storm.kev /tmp/chaos.pcapng
node bin/qnxshark.mjs diagnose captures/chaos_storm.kev --json

# With the live guest running:
node bin/qnxshark.mjs attach 127.0.0.1:9101 --mode tcp_guardian --seconds 2 --out /tmp/aegis-live.pcapng
```

#### Verify the checked-in evidence and host build

```bash
(cd captures && sha256sum -c SHA256SUMS)
npm run typecheck
npm run test:trace
npm run test:cli
npm run test:extcap
npm run test:ai
```

### Q9 · How the project meets the main technology requirement

AegisQNX is both a native QNX 8.0 application and a host-based debugging tool for QNX 8.0 development. The following products and APIs are directly implemented in the repository. Film times refer to the regenerated 117.97-second master in `assets/demo-beats.json`.

| QNX 8.0 product or API | Verified implementation | Guest output and demo evidence |
| --- | --- | --- |
| **QNX Everywhere / QNX SDP 8.0; qcc; x86_64 and aarch64le** | `qnx/Makefile` lines 4–9 define the C11 flags and seven binaries. `scripts/build-qnx.sh` lines 10 and 14 invoke `qcc -Vgcc_ntox86_64` and `qcc -Vgcc_ntoaarch64le`; lines 19 and 35–38 compile the policy and secure QEMU image. | `SPIKE_LOG.md` line 10: `QNX aegis-qnx 8.0.0 … x86pc x86_64`. Film **01:43–01:48** shows Target & Proof and reproducible build provenance; **01:48–01:52** shows `./scripts/build-qnx.sh --check-aarch64`. |
| **Neutrino message passing and resource managers** | `actuator_devctl()` at `qnx/aegis_brake.c:239`; `motor_devctl()` at `qnx/aegis_motor.c:218`; `lidar_devctl()` at `qnx/aegis_lidar.c:179`. `ChannelCreate(_NTO_CHF_FIXED_PRIORITY)` appears at brake line 354, motor line 347, and LiDAR line 338. `secpol_resmgr_attach()` attaches `/dev/aegis/actuator`, `/dev/aegis/motor`, and `/dev/aegis/lidar`. | Guest log at `SPIKE_LOG.md:155–158` records UID-200 brake and motor requests returning `EPERM`. Film **01:12–01:28** opens the Fused inspector, selects `DCMD_AEGIS_SET_CMD`, and highlights the refused `brake_pct` bytes. |
| **Immutable secpol and six custom abilities** | Seven types are declared at `qnx/aegis.secpol:55–61`; six abilities at lines 459–464; the untrusted IVI allow-list at lines 577–584 omits actuator writes and LiDAR abilities. `create_or_lookup_ability()` calls `procmgr_ability_create()` at `qnx/aegis_guardian.c:295–300`, used for all six at lines 1804–1809. `caller_has_ability()` calls `iofunc_client_info_able()` at brake lines 176–200 and motor lines 162–181. | Checked-in guest evidence: `policy id:e98c034c (immutable)` at `SPIKE_LOG.md:12`, seven compiled types at lines 43–49, and IVI `--LI` ability masks at lines 115–120 (lines 115–116 actuator write, lines 117–118 LiDAR, lines 119–120 status masks). Film **00:25–00:43** demonstrates the policy diff and weakened 3D collision; **01:43–01:48** shows `SECPOL IMMUTABLE` and all six ability columns. |
| **PID-scoped QNX shared memory** | `aegis_pointcloud_t` is defined at `qnx/aegis_proto.h:160–171`; `_Static_assert(sizeof(aegis_pointcloud_t) == 1488)` is at line 201. `lidar_devctl()` calls `shm_create_handle(..., O_RDONLY, ...)` at `qnx/aegis_lidar.c:229–268` and sets `req.byte_len = sizeof(aegis_pointcloud_t)`. Planner calls `shm_open_handle()` at `qnx/aegis_planner.c:62–83`; the untrusted hijack attempt is at `qnx/aegis_infotainment.c:148–158`. | `SPIKE_LOG.md:148` records `aegis-planner opened zero-copy shm_handle=0xa (180 rays)`; lines 153–154 record the UID-200 `ESRCH` denial. Film **01:20–01:28** shows packet-level access evidence; **01:43–01:48** shows process and ability locks. The current source ABI is **1,488 B**. |
| **Native `SCHED_SPORADIC` and fixed-priority channels** | `main()` in `qnx/aegis_infotainment.c:214–239` sets priority 10, low priority 2, a 50,000,000 ns replenishment period, an 8,000,000 ns initial budget, and calls `sched_setscheduler(0, SCHED_SPORADIC, &sp)` at line 227. Brake, Motor, and LiDAR use `_NTO_CHF_FIXED_PRIORITY` channels at the resource-manager lines cited above, and Planner uses fixed-priority scheduling (priority 14) via `sched_setparam()` at `qnx/aegis_planner.c:123`. | `SPIKE_LOG.md:136` records `armed SCHED_SPORADIC (hi=10 -> lo=2, budget=8ms/50ms)`. Film **01:05–01:12** shows the budget dropping 10 → 2 and replenishing 2 → 10. |
| **`CLOCK_MONOTONIC`, kernel pulses, and watchdog fail-safe** | Brake arms 35 ms at `qnx/aegis_brake.c:321`, registers `pulse_attach()` at line 365, and creates its monotonic timer at line 373. Motor equivalents are lines 314, 358, and 366 in `qnx/aegis_motor.c`. | `SPIKE_LOG.md:159–160` records motor torque-cut and brake watchdog pulses at T22. Film **00:49–01:05** shows AEB 100%, 0 N·m torque cut, and Guardian restarts. |
| **Process-manager death notification and respawn** | Guardian registers the updateable pulse with `MsgRegisterEvent()` at `qnx/aegis_guardian.c:1831` and `procmgr_event_notify_add(PROCMGR_EVENT_PROCESS_DEATH, &ev)` at line 1835. The receive path logs the death pulse at lines 703–708. Six abilities are initialized at lines 1804–1809. | `SPIKE_LOG.md:163–175` records LiDAR and Planner death pulses and respawns. Film **00:49–01:05** shows two restarts while the isolated car retains its safe stop. |
| **`tracelogger` / native `.kev` kernel tracing** | `parseKev()` is implemented at `shared/kevParser.mjs:383`; `encodePcapng()` at `shared/pcapngCodec.mjs:341` emits `LINKTYPE_USER0` (147), assigned at line 12. `qnxshark inspect`, `convert`, `attach`, and `diagnose` are dispatched at `bin/qnxshark.mjs:366–369`. | Chaos Storm contains **118,415** decoded kernel events and **50,661** Fused packets. Film **01:12–01:28** shows the native event and C11-byte walkthrough. The 14-file manifest is `captures/SHA256SUMS`. |
| **QNX target connection and qconn host tooling** | Target & Proof exposes offline, QEMU, Guardian TCP, qconn, and SSH modes in `client/src/components/trace/CryptographicProofView.tsx:333–400`. The standalone qconn attach path is `bin/qnxshark.mjs:295–309`. | `SPIKE_LOG.md:3–4` records Guardian TCP on 9101 and qconn forwarding on 8000 in the QNX 8.0.0 guest. Film **01:43–01:48** shows the attach controls and real guest process table. |
| **QNX-aware deterministic forensics and portable dissection** | `analyzeQnxTrace()` at `shared/aiForensics.mjs:373`, `compileNaturalLanguageToFilter()` at line 763, `answerDeterministicQuestion()` at line 948, and `discoverTraceTopology()` at line 1087 operate on parsed trace data. `tools/wireshark/qnx_ipc.lua` registers struct ID 8 and USER0; `tools/wireshark/qnxshark_extcap.py:47` declares DLT 147. | Film **01:28–01:43** shows cited AI Forensics and a separately labeled synthetic generic trace. Wireshark® interoperability is optional; the built-in inspector does not require it. |

**Policy-ID provenance:** the checked-in captures and `SPIKE_LOG.md` belong to **`e98c034c`**. The current hardened policy rebuild is **`a550b69f`**. `secpolcompile` hashes policy contents per build, so the two immutable IDs must not be conflated.

**License compliance:** the comparison covers two C11 application architectures running on QNX 8.0.0 and their vehicle-scenario outcomes. It contains no cross-OS comparison or raw operating-system performance benchmark, consistent with QNX Non-Commercial License §4.6(i).

### Q10 · Upstream project URL — Open-Source Contribution & Ports only

Leave blank (this is not an Open-Source Contribution & Ports entry).

### Q11 · Pull request URL — Open-Source Contribution & Ports only

Leave blank (this is not an Open-Source Contribution & Ports entry).

### Q12 · Codelab URL

```text
https://pauljones0.github.io/aegis-qnx/codelab/
```

### Q13 · Likelihood of using QNX again

```text
Very likely
```

### Q14 · Skills or knowledge gained from the hackathon

```text
Significantly
```

### Q15 · AI tools disclosure

I used AI coding, test-generation, and copy-editing assistants for implementation suggestions, refactors, test cases, and editorial revisions across C11, TypeScript, JavaScript, Python, Lua, the launch script, and submission materials. I reviewed the resulting changes and used the native build, protocol, interoperability, browser, capture-integrity, and video QA commands listed above to verify the delivered work.

The launch film's 16 spoken beats use **ElevenLabs Eleven v4** with the **Liam** voice, supplied to the reproducible build through `AEGIS_VOICE_DIR`. The offline narration fallback is **edge-tts** with `en-US-AndrewMultilingualNeural` at `+12%`. The music and sound effects are synthesized locally; no third-party music or samples are used.

Inside the product, **AI Forensics Copilot is offline and deterministic by default**. It parses the active trace, generates packet-cited causal explanations, compiles natural-language display filters, discovers process topology, and proposes secpol/C11 patches without sending trace data to a model. An optional **bring-your-own-key** assistant can use the same trace context only when the user explicitly configures it. The **Try generic .kev** button loads a clearly labeled synthetic interoperability fixture; it is not represented as a guest recording.

### Q16 · Age-of-majority confirmation

- [x] I am at least the age of majority where I reside.

### Q17 · Eligible-jurisdiction confirmation

- [x] I am from an eligible jurisdiction to compete.

### Q18 · Promotion-entity affiliation confirmation

- [x] I am not an employee, representative, or agent of the Promotion Entities of this hackathon (sponsor, administrator, or any affiliates).

## Step 4 — Submit

### Official Rules and Devpost Terms checkbox

- [x] I have read and agree to be bound by the Official Rules and the Devpost Terms of Service.

### Final checklist before pressing “Submit project”

- [ ] Step 1 name and pitch match the 43-character and 137-character answers above; the 1500 × 1000 thumbnail is uploaded.
- [ ] Step 2 About, exactly 25 tags, three Try it out URLs, and all seven gallery images are present.
- [ ] The demo video is **public on YouTube**, plays in a signed-out browser, and its URL has replaced the placeholder in Step 2 Q5.
- [ ] Step 3 selects `Individual`, `Canada`, `New`, and `Developer Tooling & Host Tools`; organization, Q10, and Q11 are blank.
- [ ] Q8 includes QNX 8.0.0, x86_64 QEMU, the aarch64le compile check, the exact toolchain, and live/offline commands.
- [ ] Q9 retains the exact source references, guest output, and film timestamps, including Target & Proof at 01:43–01:48 and Codelab at 01:48–01:52.
- [ ] The public repository shows the [MIT License](./LICENSE) in its About section and remains free to test through judging.
- [ ] `(cd captures && sha256sum -c SHA256SUMS)` reports all 14 files OK; `npm run typecheck` exits 0.
- [ ] The final page contains no cross-OS benchmark and retains the nominative Wireshark® notice below.
- [ ] Q16–Q18 and the Official Rules checkbox are checked. I can continue editing until the deadline.

---

**Trademark notice:** Wireshark® is a registered trademark of the Wireshark Foundation. AegisQNX is an independent project and is not affiliated with or endorsed by the Wireshark Foundation.
