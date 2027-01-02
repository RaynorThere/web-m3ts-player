#!/usr/bin/env node
// Makes smaller quality variants of .m2ts episodes for weak connections, next to the originals:
//   EP1.m2ts  →  EP1 [1080p].m2ts, EP1 [720p].m2ts
// The player groups them by name and offers them in its "Jakość" menu (red key). Upload the new
// files to the same Drive folder as the original (and add them in the app with "Dodaj z Dysku").
//
//   node tools/make-variants.mjs [--only 1080p,720p] [--preset slow] [--force] <file.m2ts | folder>...
//
// Video: H.264 (x264, CRF with a bitrate cap, 2 s keyframe interval for quick seeking).
// Audio: every track as AAC (LPCM takes ~1.5 Mb/s per stereo track; AAC ~0.2).
// Subtitles: PGS tracks are copied unchanged. Track order is kept, so the player's remembered
// audio/subtitle choice applies to every variant.
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, dirname, extname, join } from 'node:path';

const PROFILES = {
  // Visually close to the Blu-ray at a fraction of the size (~3–8 Mb/s depending on the content).
  '1080p': { height: 1080, crf: 19, maxrate: '10M', bufsize: '20M', level: '4.1' },
  // For a really weak connection (~2–4 Mb/s).
  '720p': { height: 720, crf: 21, maxrate: '5M', bufsize: '10M', level: '4.0' },
};

const args = process.argv.slice(2);
const opt = (name, fallback) => {
  const i = args.indexOf(name);
  if (i < 0) return fallback;
  const v = args[i + 1];
  args.splice(i, 2);
  return v;
};
const flag = (name) => {
  const i = args.indexOf(name);
  if (i >= 0) args.splice(i, 1);
  return i >= 0;
};
const only = opt('--only', Object.keys(PROFILES).join(',')).split(',').map((s) => s.trim());
const preset = opt('--preset', 'slow');
const force = flag('--force');
if (!args.length || args.some((a) => a.startsWith('--'))) {
  console.error('Usage: node tools/make-variants.mjs [--only 1080p,720p] [--preset slow] [--force] <file.m2ts | folder>...');
  process.exit(1);
}
for (const p of only) {
  if (!PROFILES[p]) {
    console.error(`Unknown profile "${p}" (available: ${Object.keys(PROFILES).join(', ')})`);
    process.exit(1);
  }
}

const isVariant = (name) => /\[[^\]]+\]\.[^.]+$/.test(name);
const inputs = args.flatMap((a) =>
  statSync(a).isDirectory()
    ? readdirSync(a)
        .filter((n) => /\.(m2ts|mts)$/i.test(n) && !isVariant(n))
        .sort((x, y) => x.localeCompare(y, undefined, { numeric: true }))
        .map((n) => join(a, n))
    : [a],
);

function probe(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=index,codec_type,codec_name,channels,height,field_order', '-of', 'json', file], { encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`ffprobe failed for ${file}: ${r.stderr}`);
  return JSON.parse(r.stdout).streams;
}

function encode(input, label, profile) {
  const ext = extname(input);
  const output = join(dirname(input), `${basename(input, ext)} [${label}]${ext}`);
  if (existsSync(output) && !force) {
    console.log(`skip (exists): ${output}`);
    return;
  }
  const streams = probe(input);
  const video = streams.find((s) => s.codec_type === 'video');
  if (!video) throw new Error(`no video in ${input}`);
  const audio = streams.filter((s) => s.codec_type === 'audio');
  const subs = streams.filter((s) => s.codec_type === 'subtitle' && s.codec_name === 'hdmv_pgs_subtitle');

  const filters = [];
  if (['tt', 'bb', 'tb', 'bt'].includes(video.field_order)) filters.push('bwdif');
  if (video.height > profile.height) filters.push(`scale=-2:${profile.height}:flags=lanczos`);

  const part = `${output}.part`;
  const ff = [
    '-hide_banner', '-v', 'error', '-stats', '-y',
    '-i', input,
    '-map', `0:${video.index}`,
    ...audio.flatMap((s) => ['-map', `0:${s.index}`]),
    ...subs.flatMap((s) => ['-map', `0:${s.index}`]),
    ...(filters.length ? ['-vf', filters.join(',')] : []),
    '-c:v', 'libx264', '-preset', preset, '-crf', String(profile.crf),
    '-maxrate', profile.maxrate, '-bufsize', profile.bufsize,
    '-profile:v', 'high', '-level:v', profile.level, '-pix_fmt', 'yuv420p',
    '-g', '48', '-keyint_min', '24',
    '-c:a', 'aac',
    ...audio.flatMap((s, i) => [`-b:a:${i}`, (s.channels ?? 2) > 2 ? '384k' : '192k']),
    '-c:s', 'copy',
    '-max_muxing_queue_size', '4096',
    // m2ts mode keeps PGS as Blu-ray subtitle streams (AAC is stored as private data; the player knows).
    '-f', 'mpegts', '-mpegts_m2ts_mode', '1',
    part,
  ];
  console.log(`\n${basename(input)} → ${basename(output)}  (${audio.length} audio, ${subs.length} PGS)`);
  const t0 = Date.now();
  const r = spawnSync('ffmpeg', ff, { stdio: 'inherit' });
  if (r.status !== 0) {
    rmSync(part, { force: true });
    throw new Error(`ffmpeg failed (${r.status}) for ${output}`);
  }
  renameSync(part, output);
  const mb = (f) => (statSync(f).size / 1e6).toFixed(0);
  console.log(`done in ${((Date.now() - t0) / 60000).toFixed(1)} min: ${mb(output)} MB (original ${mb(input)} MB)`);
}

let failed = 0;
for (const input of inputs) {
  for (const label of only) {
    try {
      encode(input, label, PROFILES[label]);
    } catch (e) {
      failed++;
      console.error(String(e instanceof Error ? e.message : e));
    }
  }
}
process.exit(failed ? 1 : 0);
