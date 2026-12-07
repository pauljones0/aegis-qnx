#!/usr/bin/env python3
"""
AegisQNX demo studio — synthesized (license-clean) audio stems.

Reads a cue sheet JSON produced by scripts/build-demo-video.mjs and writes two 48 kHz stereo WAVs:
  * music.wav — warm electronic pad + soft pulse arpeggio + sub, already ducked under every narration
                interval (gain envelope from the measured beat timings) and swelling on the cold open
                and the end card.
  * sfx.wav   — tactile cues timed to visual frames: cursor clicks, camera/seam whooshes, a low thud on
                impact, a confirm chime on the safe stop / import discovery.

Nothing is downloaded: every sample is generated here from NumPy oscillators, noise, and an FFT
convolution reverb with a synthetic impulse response. Deterministic (fixed seed).

Usage: python3 demo-studio-audio.py cues.json out_dir
"""
import json
import sys
import wave

import numpy as np

SR = 48000
RNG = np.random.default_rng(2026)


def write_wav(path, stereo):
    stereo = np.clip(stereo, -1.0, 1.0)
    pcm = (stereo * 32767.0).astype(np.int16)
    with wave.open(path, "wb") as w:
        w.setnchannels(2)
        w.setsampwidth(2)
        w.setframerate(SR)
        w.writeframes(pcm.tobytes())


def db(x):
    return 10.0 ** (x / 20.0)


def fft_filter(sig, lo=None, hi=None, order=2.0):
    """Zero-phase spectral band filter (smooth Butterworth-like magnitude)."""
    n = len(sig)
    size = 1 << int(np.ceil(np.log2(max(2, n))))
    spec = np.fft.rfft(sig, size)
    f = np.fft.rfftfreq(size, 1.0 / SR)
    mag = np.ones_like(f)
    if hi is not None:
        mag *= 1.0 / np.sqrt(1.0 + (f / hi) ** (2 * order))
    if lo is not None:
        with np.errstate(divide="ignore"):
            mag *= 1.0 / np.sqrt(1.0 + (lo / np.maximum(f, 1e-3)) ** (2 * order))
    return np.fft.irfft(spec * mag, size)[:n]


def reverb_ir(seconds=2.4, damp_hz=5200.0, seed=7):
    rng = np.random.default_rng(seed)
    n = int(seconds * SR)
    t = np.arange(n) / SR
    left = rng.standard_normal(n) * np.exp(-t * 3.1)
    right = rng.standard_normal(n) * np.exp(-t * 3.0)
    left = fft_filter(left, lo=180, hi=damp_hz)
    right = fft_filter(right, lo=180, hi=damp_hz)
    left[: int(0.012 * SR)] *= np.linspace(0, 1, int(0.012 * SR))
    right[: int(0.017 * SR)] *= np.linspace(0, 1, int(0.017 * SR))
    norm = np.sqrt(np.sum(left ** 2) + np.sum(right ** 2)) + 1e-9
    return left / norm, right / norm


def convolve(sig, ir):
    n = len(sig) + len(ir) - 1
    size = 1 << int(np.ceil(np.log2(n)))
    out = np.fft.irfft(np.fft.rfft(sig, size) * np.fft.rfft(ir, size), size)
    return out[: len(sig)]


def adsr(n, a, d, s, r, sustain_len=None):
    a_n, d_n, r_n = int(a * SR), int(d * SR), int(r * SR)
    s_n = max(0, n - a_n - d_n - r_n) if sustain_len is None else int(sustain_len * SR)
    env = np.concatenate([
        np.linspace(0, 1, max(1, a_n), endpoint=False),
        np.linspace(1, s, max(1, d_n), endpoint=False),
        np.full(s_n, s),
        np.linspace(s, 0, max(1, r_n)),
    ])
    if len(env) < n:
        env = np.pad(env, (0, n - len(env)))
    return env[:n]


def midi_hz(m):
    return 440.0 * 2.0 ** ((m - 69) / 12.0)


# ---------------------------------------------------------------- music ----------------------------------
def build_music(total, voice, swells, tempo=96.0):
    n = int(total * SR) + SR
    L = np.zeros(n)
    R = np.zeros(n)
    beat = 60.0 / tempo
    bar = beat * 4
    # Dm9 · Bbmaj7 · Fmaj7/A · C6sus — warm, unresolved, forward.
    chords = [
        [50, 57, 60, 64, 65, 69],
        [46, 53, 57, 62, 65, 69],
        [45, 53, 57, 60, 64, 67],
        [48, 55, 60, 62, 67, 69],
    ]
    roots = [38, 34, 33, 36]
    t_all = np.arange(n) / SR

    # Pad: detuned partial stacks, slow swells per chord (2 bars each).
    seg = 2 * bar
    k = 0
    start = 0.0
    while start < total + seg:
        ch = chords[k % 4]
        i0 = int(start * SR)
        dur = seg + 0.9
        m = int(dur * SR)
        if i0 >= n:
            break
        m = min(m, n - i0)
        tt = np.arange(m) / SR
        env = adsr(m, 1.1, 0.6, 0.82, 1.2)
        for j, note in enumerate(ch):
            f = midi_hz(note + 12 if j > 2 else note)
            for det, pan in ((-0.07, 0.25), (0.07, 0.75)):
                ff = f * 2 ** (det / 12)
                phase = RNG.uniform(0, 2 * np.pi)
                wave_ = (np.sin(2 * np.pi * ff * tt + phase) * 0.62
                         + np.sin(2 * np.pi * 2 * ff * tt + phase) * 0.18
                         + np.sin(2 * np.pi * 3 * ff * tt + phase) * 0.07)
                amp = 0.05 / (1 + j * 0.18)
                L[i0:i0 + m] += wave_ * env * amp * (1 - pan)
                R[i0:i0 + m] += wave_ * env * amp * pan
        start += seg
        k += 1

    # Pulse: soft plucked 8th-note arpeggio with gentle filter movement.
    step = beat / 2
    idx = 0
    t = 0.0
    while t < total:
        chord_i = int(t // seg) % 4
        ch = chords[chord_i]
        pattern = [0, 3, 4, 5, 2, 4, 3, 5]
        note = ch[pattern[idx % 8]] + 12
        f = midi_hz(note)
        m = int(0.42 * SR)
        i0 = int(t * SR)
        if i0 + m > n:
            break
        tt = np.arange(m) / SR
        env = np.exp(-tt * 9.0) * (1 - np.exp(-tt * 400))
        tri = 2 / np.pi * np.arcsin(np.sin(2 * np.pi * f * tt))
        sig = (0.55 * np.sin(2 * np.pi * f * tt) + 0.45 * tri) * env * 0.055
        accent = 1.0 if idx % 4 == 0 else 0.72
        pan = 0.5 + 0.28 * np.sin(idx * 0.7)
        L[i0:i0 + m] += sig * accent * (1 - pan)
        R[i0:i0 + m] += sig * accent * pan
        idx += 1
        t += step

    # Sub bass: root on each beat with a soft pump (side-chain feel without a kick).
    t = 0.0
    bi = 0
    while t < total:
        chord_i = int(t // seg) % 4
        f = midi_hz(roots[chord_i])
        m = int(beat * SR)
        i0 = int(t * SR)
        if i0 + m > n:
            break
        tt = np.arange(m) / SR
        env = (1 - np.exp(-tt * 30)) * np.exp(-tt * 1.6)
        sig = np.sin(2 * np.pi * f * tt) * env * 0.11
        L[i0:i0 + m] += sig
        R[i0:i0 + m] += sig
        # Soft felt kick on beats 1 and 3.
        if bi % 2 == 0:
            km = int(0.22 * SR)
            kt = np.arange(km) / SR
            kf = 52 + 70 * np.exp(-kt * 38)
            kick = np.sin(2 * np.pi * np.cumsum(kf) / SR) * np.exp(-kt * 16) * 0.10
            L[i0:i0 + km] += kick
            R[i0:i0 + km] += kick
        # Airy shaker on off-beats.
        hm = int(0.06 * SR)
        hi0 = i0 + int(beat * SR / 2)
        if hi0 + hm < n:
            noise = RNG.standard_normal(hm) * np.exp(-np.arange(hm) / SR * 70) * 0.012
            L[hi0:hi0 + hm] += noise * 0.8
            R[hi0:hi0 + hm] += noise
        bi += 1
        t += beat

    L = fft_filter(L, lo=35, hi=9000)
    R = fft_filter(R, lo=35, hi=9000)
    irl, irr = reverb_ir(2.8, 4200, seed=11)
    L = L * 0.78 + convolve(L, irl) * 0.9
    R = R * 0.78 + convolve(R, irr) * 0.9

    # Ducking envelope (dB): free = 0, under narration = -11; swells add on top.
    g_db = np.zeros(n)
    for s, e in voice:
        a = int(max(0, s - 0.12) * SR)
        b = int(min(total, e + 0.18) * SR)
        g_db[a:b] = -11.0
    for s, e, boost in swells:
        a = int(max(0, s) * SR)
        b = int(min(total, e) * SR)
        g_db[a:b] += boost
    # Smooth with attack/release (fast down, slow up) via a two-pass one-pole in dB domain.
    out = np.empty_like(g_db)
    att = np.exp(-1.0 / (0.09 * SR))
    rel = np.exp(-1.0 / (0.45 * SR))
    y = g_db[0]
    # Process in decimated domain for speed, then interpolate.
    dec = 48
    gd = g_db[::dec]
    sm = np.empty_like(gd)
    att_d = att ** dec
    rel_d = rel ** dec
    for i, x in enumerate(gd):
        coef = att_d if x < y else rel_d
        y = coef * y + (1 - coef) * x
        sm[i] = y
    out = np.interp(np.arange(n), np.arange(len(sm)) * dec, sm)
    gain = db(out)
    # Fade in / out.
    fade_in = int(0.25 * SR)
    gain[:fade_in] *= np.linspace(0, 1, fade_in)
    fo = int(1.8 * SR)
    end = int(total * SR)
    gain[end - fo:end] *= np.linspace(1, 0, fo) ** 1.6
    gain[end:] = 0
    L *= gain
    R *= gain
    return np.stack([L[:end], R[:end]], axis=1)


# ---------------------------------------------------------------- sfx ------------------------------------
def sfx_click():
    m = int(0.09 * SR)
    t = np.arange(m) / SR
    tick = RNG.standard_normal(m) * np.exp(-t * 900)
    tick = fft_filter(tick, lo=2500, hi=11000)
    blip = np.sin(2 * np.pi * 2350 * t) * np.exp(-t * 160) * 0.35
    body = np.sin(2 * np.pi * 190 * t) * np.exp(-t * 90) * 0.45
    sig = tick * 0.9 + blip + body
    sig /= np.max(np.abs(sig)) + 1e-9
    return np.stack([sig * 0.95, sig], axis=1) * 0.55


def sfx_whoosh(dur=0.5, direction=-1):
    m = int(dur * SR)
    t = np.arange(m) / SR
    noise = RNG.standard_normal(m)
    # Time-varying band-pass via short FFT blocks: centre sweeps 600 Hz -> 3.2 kHz -> 900 Hz.
    out = np.zeros(m)
    block = 1024
    win = np.hanning(block)
    hop = block // 4
    for i in range(0, m - block, hop):
        k = (i + block / 2) / m
        centre = 600 + 2600 * np.sin(np.pi * k) ** 1.4
        seg = noise[i:i + block] * win
        spec = np.fft.rfft(seg)
        f = np.fft.rfftfreq(block, 1 / SR)
        bw = centre * 0.9
        mag = np.exp(-0.5 * ((f - centre) / bw) ** 2)
        out[i:i + block] += np.fft.irfft(spec * mag, block) * win
    env = np.sin(np.pi * np.clip(t / dur, 0, 1)) ** 1.6
    sig = out * env
    sig /= np.max(np.abs(sig)) + 1e-9
    pan = 0.5 + 0.38 * direction * (np.linspace(-1, 1, m))
    return np.stack([sig * (1 - pan), sig * pan], axis=1) * 0.62


def sfx_thud():
    m = int(1.1 * SR)
    t = np.arange(m) / SR
    f = 34 + 46 * np.exp(-t * 9)
    boom = np.sin(2 * np.pi * np.cumsum(f) / SR) * np.exp(-t * 4.2)
    crunch = fft_filter(RNG.standard_normal(m) * np.exp(-t * 22), lo=120, hi=2400) * 0.55
    glass = fft_filter(RNG.standard_normal(m) * np.exp(-t * 9), lo=3500, hi=9000) * 0.08
    sig = np.tanh((boom + crunch + glass) * 1.8)
    sig /= np.max(np.abs(sig)) + 1e-9
    return np.stack([sig, sig * 0.96], axis=1) * 0.92


def sfx_chime():
    m = int(1.9 * SR)
    t = np.arange(m) / SR
    sig = np.zeros(m)
    for f0, delay, amp in ((1318.5, 0.0, 1.0), (1975.5, 0.085, 0.8)):
        d = int(delay * SR)
        tt = t[: m - d]
        partials = (np.sin(2 * np.pi * f0 * tt) + 0.32 * np.sin(2 * np.pi * f0 * 2.76 * tt) * np.exp(-tt * 6)
                    + 0.18 * np.sin(2 * np.pi * f0 * 5.4 * tt) * np.exp(-tt * 11))
        sig[d:] += partials * np.exp(-tt * 3.4) * (1 - np.exp(-tt * 900)) * amp
    sig /= np.max(np.abs(sig)) + 1e-9
    irl, irr = reverb_ir(1.6, 7000, seed=3)
    L = sig * 0.8 + convolve(sig, irl) * 1.4
    R = sig * 0.8 + convolve(sig, irr) * 1.4
    st = np.stack([L, R], axis=1)
    return st / (np.max(np.abs(st)) + 1e-9) * 0.5


def sfx_blip():
    m = int(0.12 * SR)
    t = np.arange(m) / SR
    sig = np.sin(2 * np.pi * (880 + 500 * t / 0.12) * t) * np.exp(-t * 38) * (1 - np.exp(-t * 2000))
    return np.stack([sig, sig], axis=1) * 0.22


def sfx_riser(dur=1.2):
    m = int(dur * SR)
    t = np.arange(m) / SR
    noise = fft_filter(RNG.standard_normal(m), lo=800, hi=7000)
    env = (t / dur) ** 2.4
    tone = np.sin(2 * np.pi * np.cumsum(220 + 660 * (t / dur) ** 2) / SR) * 0.25
    sig = (noise * 0.6 + tone) * env
    sig /= np.max(np.abs(sig)) + 1e-9
    return np.stack([sig, sig], axis=1) * 0.35


def build_sfx(total, cues):
    n = int(total * SR)
    out = np.zeros((n, 2))
    cache = {}
    for cue in cues:
        kind = cue["kind"]
        key = (kind, cue.get("dur"), cue.get("dir"))
        if key not in cache:
            if kind == "click":
                cache[key] = sfx_click()
            elif kind == "whoosh":
                cache[key] = sfx_whoosh(cue.get("dur", 0.5), cue.get("dir", -1))
            elif kind == "thud":
                cache[key] = sfx_thud()
            elif kind == "chime":
                cache[key] = sfx_chime()
            elif kind == "blip":
                cache[key] = sfx_blip()
            elif kind == "riser":
                cache[key] = sfx_riser(cue.get("dur", 1.2))
            else:
                continue
        clip = cache[key] * db(cue.get("gainDb", 0.0))
        # Whooshes peak mid-clip: centre them on the cue time; everything else starts on the frame.
        offset = -len(clip) // 2 if kind == "whoosh" else (-len(clip) if kind == "riser" else 0)
        i0 = int(cue["t"] * SR) + offset
        a = max(0, i0)
        b = min(n, i0 + len(clip))
        if b > a:
            out[a:b] += clip[a - i0:b - i0]
    return out


def main():
    cue_path, out_dir = sys.argv[1], sys.argv[2]
    spec = json.load(open(cue_path))
    total = float(spec["duration"])
    music = build_music(total, spec["voice"], spec.get("swells", []), spec.get("tempo", 96.0))
    peak = np.max(np.abs(music)) + 1e-9
    music = music / peak * 0.7
    write_wav(f"{out_dir}/music.wav", music)
    sfx = build_sfx(total, spec["cues"])
    write_wav(f"{out_dir}/sfx.wav", sfx)
    print(json.dumps({"music_peak": float(np.max(np.abs(music))), "sfx_peak": float(np.max(np.abs(sfx))), "cues": len(spec["cues"])}))


if __name__ == "__main__":
    main()
