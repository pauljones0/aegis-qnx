#!/usr/bin/env node
/**
 * Broadcast QA for assets/aegis-qnx-demo.mp4.
 *
 *   node scripts/qa-demo-video.mjs [out-dir]     (default .run/s4-qa)
 *
 * Writes a 4-second tiled storyboard, prints ffprobe stream facts, integrated loudness, volumedetect,
 * and scans every consecutive frame pair for motion so frozen stretches longer than 1.5 s fail.
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const MP4 = path.join(ROOT, 'assets', 'aegis-qnx-demo.mp4');
const OUT = path.resolve(process.argv[2] || path.join(ROOT, '.run', 's4-qa'));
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
check(v?.codec_name === 'h264' && v.width === 1920 && v.height === 1080 && v.pix_fmt === 'yuv420p' && v.r_frame_rate === '30/1',
  `video ${v?.codec_name} ${v?.width}x${v?.height} ${v?.pix_fmt} ${v?.r_frame_rate}`);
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

// Loudness + volumedetect.
const ln = spawnSync(FFMPEG, ['-hide_banner', '-i', MP4, '-map', '0:a:0', '-af', 'loudnorm=I=-16:TP=-1.5:LRA=11:print_format=json,volumedetect', '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 64 << 20 });
const txt = `${ln.stdout}${ln.stderr}`;
const j = JSON.parse(txt.match(/\{[^{}]*"input_i"[^{}]*\}/g).at(-1));
const mean = Number(txt.match(/mean_volume: (-?[\d.]+) dB/)[1]);
const max = Number(txt.match(/max_volume: (-?[\d.]+) dB/)[1]);
check(Math.abs(Number(j.input_i) + 16) <= 1.0, `integrated loudness ${j.input_i} LUFS (target -16), true peak ${j.input_tp} dBTP`);
check(mean > -40 && max <= -0.5, `volumedetect mean ${mean} dB, max ${max} dB`);

// Silence scan: no narration-free dead air longer than 2.5 s anywhere (music + SFX bed must hold).
const sil = spawnSync(FFMPEG, ['-hide_banner', '-i', MP4, '-map', '0:a:0', '-af', 'silencedetect=n=-50dB:d=1.0', '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 64 << 20 });
const silences = [...`${sil.stderr}`.matchAll(/silence_duration: ([\d.]+)/g)].map((m) => Number(m[1]));
check(silences.length === 0, `dead-silence gaps ≥1 s at -50 dB: ${silences.length}`);

// Motion scan: mean absolute luma difference between consecutive frames.
const md = spawnSync(FFMPEG, ['-hide_banner', '-i', MP4, '-map', '0:v:0', '-vf', 'scale=480:270,tblend=all_mode=difference,signalstats,metadata=print:key=lavfi.signalstats.YAVG:file=-', '-f', 'null', '-'], { encoding: 'utf8', maxBuffer: 256 << 20 });
const diffs = [...md.stdout.matchAll(/lavfi\.signalstats\.YAVG=([\d.]+)/g)].map((m) => Number(m[1]));
let run = 0;
let longest = 0;
let longestAt = 0;
diffs.forEach((d, i) => {
  if (d < 0.02) {
    run += 1;
    if (run > longest) { longest = run; longestAt = (i - run + 1) / 30; }
  } else run = 0;
});
const moving = diffs.filter((d) => d >= 0.02).length;
check(longest / 30 <= 1.5, `longest frozen stretch ${(longest / 30).toFixed(2)} s at ${longestAt.toFixed(2)} s (≤1.5 s); ${moving}/${diffs.length} frame pairs in motion`);

// Storyboard: one frame every 4 s, 6 columns.
const tiles = Math.ceil(dur / 4);
const rows = Math.ceil(tiles / 6);
const board = path.join(OUT, 'storyboard.png');
execFileSync(FFMPEG, ['-y', '-hide_banner', '-loglevel', 'error', '-i', MP4, '-vf',
  `fps=1/4,scale=480:-1,drawtext=font=monospace:text='%{pts\\:hms}':x=8:y=8:fontsize=18:fontcolor=white:box=1:boxcolor=black@0.6,tile=6x${rows}:padding=6:color=0x05080d`,
  '-frames:v', '1', board]);
console.log(`[info] storyboard ${path.relative(ROOT, board)} (${tiles} tiles)`);
fs.writeFileSync(path.join(OUT, 'qa.json'), JSON.stringify({ duration: dur, loudness: j, mean, max, silences, longestFrozenSec: longest / 30, moving, pairs: diffs.length }, null, 2));
if (failures.length) {
  console.error(`[qa] ${failures.length} failure(s)`);
  process.exit(1);
}
console.log('[qa] all broadcast checks passed');
