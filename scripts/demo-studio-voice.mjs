/**
 * Voice-first timing: synthesize (or load) one narration file per beat and measure it.
 *
 *   AEGIS_VOICE_DIR unset  -> edge-tts renders .run/tts/beat-01.mp3 … (cached by text/voice/rate)
 *   AEGIS_VOICE_DIR=/dir   -> beat-01.mp3 … beat-NN.mp3 are read from /dir (studio takes), never re-synthesized
 *
 * Every duration is probed with ffprobe; the rest of the build derives all timing from these numbers.
 */
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const FFPROBE = '/usr/bin/ffprobe';

function findUvx() {
  const candidates = [
    process.env.AEGIS_UVX,
    path.join(process.env.HOME || '', '.local/share/mise/installs/uv/latest/.mise-bins/uvx'),
    '/usr/bin/uvx',
    '/usr/local/bin/uvx',
  ].filter(Boolean);
  for (const c of candidates) if (fs.existsSync(c)) return c;
  return 'uvx';
}

export function probeDuration(file) {
  const out = execFileSync(FFPROBE, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], { encoding: 'utf8' });
  const sec = Number(out.trim());
  if (!Number.isFinite(sec) || sec <= 0.2) throw new Error(`Unusable narration file ${file} (${out.trim()})`);
  return sec;
}

export const beatFileName = (id) => `beat-${String(id).padStart(2, '0')}.mp3`;

function synthOne(uvx, text, voice, rate, outFile) {
  const tmp = `${outFile}.part.mp3`;
  let lastErr;
  for (let attempt = 1; attempt <= 8; attempt += 1) {
    try {
      fs.rmSync(tmp, { force: true });
      execFileSync(uvx, ['edge-tts', '--voice', voice, `--rate=${rate}`, '--text', text, '--write-media', tmp], {
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 90000,
      });
      if (fs.statSync(tmp).size > 4000) {
        probeDuration(tmp);
        fs.renameSync(tmp, outFile);
        return;
      }
      throw new Error('empty audio');
    } catch (err) {
      lastErr = err;
      const wait = Math.min(20, 2 * attempt);
      console.warn(`[voice] edge-tts attempt ${attempt} failed (${String(err.message).split('\n')[0]}); retrying in ${wait}s`);
      execFileSync('sleep', [String(wait)]);
    }
  }
  throw new Error(`edge-tts failed for "${text.slice(0, 40)}…": ${lastErr?.message}`);
}

/** Returns [{ id, file, voiceSec }] in beat order. */
export function prepareVoice(beats, { root, voiceCfg }) {
  const studioDir = process.env.AEGIS_VOICE_DIR ? path.resolve(process.env.AEGIS_VOICE_DIR) : null;
  const ttsDir = path.join(root, '.run', 'tts');
  const result = [];
  if (studioDir) {
    console.log(`[voice] AEGIS_VOICE_DIR=${studioDir}: using studio narration, skipping edge-tts`);
    for (const beat of beats) {
      const file = path.join(studioDir, beatFileName(beat.id));
      if (!fs.existsSync(file)) throw new Error(`AEGIS_VOICE_DIR is missing ${beatFileName(beat.id)}`);
      result.push({ id: beat.id, file, voiceSec: probeDuration(file) });
    }
    return { source: 'studio', dir: studioDir, beats: result };
  }
  fs.mkdirSync(ttsDir, { recursive: true });
  const uvx = findUvx();
  for (const beat of beats) {
    const file = path.join(ttsDir, beatFileName(beat.id));
    const key = crypto.createHash('sha256').update(JSON.stringify([beat.narration, voiceCfg.name, voiceCfg.rate])).digest('hex');
    const keyFile = `${file}.key`;
    const cached = fs.existsSync(file) && fs.existsSync(keyFile) && fs.readFileSync(keyFile, 'utf8') === key;
    if (!cached) {
      console.log(`[voice] edge-tts ${voiceCfg.name} ${voiceCfg.rate} → ${path.relative(root, file)}`);
      synthOne(uvx, beat.narration, voiceCfg.name, voiceCfg.rate, file);
      fs.writeFileSync(keyFile, key);
    }
    result.push({ id: beat.id, file, voiceSec: probeDuration(file) });
  }
  return { source: 'edge-tts', dir: ttsDir, beats: result };
}

/**
 * Lay beats end to end on the 30 fps grid. Each beat = lead + voice + tail.
 * Returns beats with startSec/endSec/voiceStartSec/voiceSec and frame indices.
 */
export function buildTimeline(beats, voice, fps) {
  let cursor = 0;
  const out = [];
  for (const beat of beats) {
    const v = voice.beats.find((b) => b.id === beat.id);
    const lead = beat.leadSec ?? 0.2;
    const tail = beat.tailSec ?? 0.4;
    const startFrame = Math.round(cursor * fps);
    const endFrame = Math.round((cursor + lead + v.voiceSec + tail) * fps);
    const startSec = startFrame / fps;
    const endSec = endFrame / fps;
    out.push({
      ...beat,
      voiceFile: v.file,
      voiceSec: v.voiceSec,
      startFrame,
      endFrame,
      frames: endFrame - startFrame,
      startSec,
      endSec,
      durSec: endSec - startSec,
      voiceStartSec: startSec + lead,
      voiceEndSec: startSec + lead + v.voiceSec,
    });
    cursor = endSec;
  }
  return out;
}
