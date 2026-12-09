#!/usr/bin/env node
/**
 * Broadcast QA for assets/aegis-qnx-demo.mp4.
 *
 *   node scripts/qa-demo-video.mjs [out-dir]     (default .run/media-qa)
 *
 * Writes a 4-second tiled storyboard, prints ffprobe stream facts, integrated loudness, volumedetect,
 * and runs FFmpeg’s freeze detector on the master and a 720p delivery encode.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MP4 = path.join(ROOT, 'assets', 'aegis-qnx-demo.mp4');
const OUT = path.resolve(process.argv[2] || path.join(ROOT, '.run', 'media-qa'));
const FFMPEG = '/usr/bin/ffmpeg';
const FFPROBE = '/usr/bin/ffprobe';
fs.mkdirSync(OUT, { recursive: true });

const failures = [];
const check = (ok, msg) => {
  console.log(`${ok ? '[PASS]' : '[FAIL]'} ${msg}`);
  if (!ok) failures.push(msg);
};

const probe = JSON.parse(execFileSync(FFPROBE, ['-v', 'error', '-show_streams', '-show_format', '-of', 'json', MP4], { encoding: 'utf8' }));
const v = probe.streams.find((s) => s.codec_type === 'video');
const a = probe.streams.find((s) => s.codec_type === 'audio');
const s = probe.streams.find((st) => st.codec_type === 'subtitle');
const dur = Number(probe.format.duration);
check(v?.codec_name === 'h264' && v.level === 42 && v.width === 1920 && v.height === 1080 && v.pix_fmt === 'yuv420p' && v.r_frame_rate === '30/1',
  `video ${v?.codec_name} ${v?.width}x${v?.height} ${v?.pix_fmt} ${v?.r_frame_rate} level ${v?.level / 10}`);
check(a?.codec_name === 'aac' && Number(a.sample_rate) === 48000 && a.channels === 2, `audio ${a?.codec_name} ${a?.sample_rate} Hz ${a?.channels} ch`);
check(s?.codec_name === 'mov_text' && s.tags?.language === 'eng', `subtitles ${s?.codec_name} (${s?.tags?.language})`);
check(dur >= 85 && dur <= 130, `duration ${dur.toFixed(2)} s (85–130 s window)`);
const atoms = [];
{
  const fd = fs.openSync(MP4, 'r');
  const size = fs.fstatSync(fd).size;
  const buf = Buffer.alloc(16);
  for (let off = 0; off < size && atoms.length < 16;) {
    fs.readSync(fd, buf, 0, 16, off);
    let len = buf.readUInt32BE(0);
    if (len === 1) len = Number(buf.readBigUInt64BE(8));
    atoms.push(buf.toString('latin1', 4, 8));
    if (len < 8) break;
    off += len;
  }
  fs.closeSync(fd);
}
check(atoms.indexOf('moov') !== -1 && atoms.indexOf('moov') < atoms.indexOf('mdat'), `faststart: top-level atoms ${atoms.join(' → ')}`);

// Measure decoded AAC directly so no gain or resampling filter changes the peak reading.
function analyzeAudio(filter) {
  const r = spawnSync(FFMPEG, ['-hide_banner', '-nostats', '-i', MP4, '-map', '0:a:0',
    '-af', filter, '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.status !== 0) throw new Error(r.stderr || r.error?.message);
  return r.stderr;
}
const meter = analyzeAudio('ebur128=peak=true:framelog=verbose').split('Summary:').at(-1);
const integrated = Number(meter.match(/I:\s+(-?[\d.]+) LUFS/)[1]);
const peak = Number(meter.match(/Peak:\s+(-?[\d.]+) dBFS/)[1]);
const volume = analyzeAudio('volumedetect');
const mean = Number(volume.match(/mean_volume: (-?[\d.]+) dB/)[1]);
const max = Number(volume.match(/max_volume: (-?[\d.]+) dB/)[1]);
check(Math.abs(integrated + 16) <= 1 && peak <= -0.5, `EBU R128 ${integrated} LUFS, true peak ${peak} dBTP`);
check(mean > -40 && max <= -0.5, `volumedetect mean ${mean} dB, max ${max} dB`);

// Silence scan: no narration-free dead air longer than 2.5 s anywhere (music + SFX bed must hold).
const silences = [...analyzeAudio('silencedetect=n=-50dB:d=1.0').matchAll(/silence_duration: ([\d.]+)/g)].map((m) => Number(m[1]));
check(silences.length === 0, `dead-silence gaps ≥1 s at -50 dB: ${silences.length}`);

// Evaluate the actual delivery streams, including any trailing freeze without an end marker.
const small = path.join(OUT, '720p.mp4');
const freezes = {};
try {
  execFileSync(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-i', MP4, '-map', '0:v:0',
    '-vf', 'scale=1280:720', '-c:v', 'libx264', '-crf', '23', '-preset', 'fast', small]);
  for (const [size, file] of [['1080p', MP4], ['720p', small]]) {
    const scan = spawnSync(FFMPEG, ['-hide_banner', '-nostats', '-i', file, '-vf', 'freezedetect=n=0.002:d=1.2', '-f', 'null', '-'],
      { encoding: 'utf8', maxBuffer: 64 << 20 });
    if (scan.status !== 0) throw new Error(scan.stderr || scan.error?.message);
    const hits = [...scan.stderr.matchAll(/lavfi\.freezedetect\.freeze_start: ([\d.]+)/g)].map((m) => Number(m[1]));
    freezes[size] = hits;
    check(hits.length === 0, `${size}: ${hits.length} freezes at n=0.002, d=1.2s${hits.length ? ' starting at ' + hits.join(', ') : ''}`);
  }
} finally {
  fs.rmSync(small, { force: true });
}

// Storyboard: one frame every 4 s, 6 columns.
const tiles = Math.ceil(dur / 4);
const rows = Math.ceil(tiles / 6);
const board = path.join(OUT, 'storyboard.png');
execFileSync(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-i', MP4, '-vf',
  `select=not(mod(n\\,120)),setpts=N*4/TB,scale=480:-1,drawtext=font=monospace:text='%{pts\\:hms}':x=8:y=8:fontsize=18:fontcolor=white:box=1:boxcolor=black@0.6,tile=6x${rows}:padding=6:color=0x05080d`,
  '-frames:v', '1', board]);
console.log(`[info] storyboard ${path.relative(ROOT, board)} (${tiles} tiles)`);
fs.writeFileSync(path.join(OUT, 'qa.json'), JSON.stringify({ duration: dur, integrated, peak, mean, max, silences, freezes }, null, 2));
if (failures.length) {
  console.error(`[qa] ${failures.length} failure(s)`);
  process.exit(1);
}
console.log('[qa] all broadcast checks passed');
