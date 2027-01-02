#!/usr/bin/env node
// Generates small synthetic .m2ts fixtures (no copyrighted content) shaped like a Blu-ray stream:
// H.264 High with B-frames + two LPCM (pcm_bluray) stereo tracks, in 192-byte M2TS packets.
//   node tools/make-fixtures.mjs
import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const out = join(dirname(fileURLToPath(import.meta.url)), '..', 'test', 'fixtures');
mkdirSync(out, { recursive: true });

const ffmpeg = (args) => execFileSync('ffmpeg', ['-hide_banner', '-v', 'error', '-y', ...args], { stdio: 'inherit' });

// 12 s, 640x360 @ 23.976, GOP 24 with B-frames; audio 1 = 440 Hz tone, audio 2 = 880 Hz tone.
ffmpeg([
  '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24000/1001:duration=12',
  '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=12',
  '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=12',
  '-map', '0:v', '-map', '1:a', '-map', '2:a',
  '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-g', '24', '-bf', '2', '-b:v', '600k',
  '-c:a', 'pcm_bluray', '-ac', '2', '-ar', '48000',
  '-f', 'mpegts', '-mpegts_m2ts_mode', '1',
  join(out, 'synthetic.m2ts'),
]);
console.log('Wrote test/fixtures/synthetic.m2ts');

// A lower-quality variant of the same clip, encoded like tools/make-variants.mjs does
// (x264 + AAC in m2ts mode): tests AAC audio and switching quality.
ffmpeg([
  '-i', join(out, 'synthetic.m2ts'),
  '-map', '0:v', '-map', '0:a',
  '-vf', 'scale=-2:240', '-c:v', 'libx264', '-profile:v', 'high', '-pix_fmt', 'yuv420p', '-g', '48', '-crf', '28',
  '-c:a', 'aac', '-b:a', '96k',
  '-f', 'mpegts', '-mpegts_m2ts_mode', '1',
  join(out, 'synthetic [240p].m2ts'),
]);
console.log('Wrote test/fixtures/synthetic [240p].m2ts');
