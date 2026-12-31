import { describe, it, expect } from 'vitest';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { demuxFile, fileSize, SAMPLE, OUT, run } from './helpers';
import { VideoRemuxer, concatBytes } from '../../src/remux/remuxer';

/** Remuxes video starting at an arbitrary byte offset, as the player does after a seek. */
function remuxFrom(start: number, length: number, tag: string) {
  const { tracks, packets } = demuxFile(SAMPLE, start, length);
  const pid = tracks.find((t) => t.kind === 'video')?.pid ?? 0x1011;
  const video = packets.filter((p) => p.pid === pid);
  const v = new VideoRemuxer(video[0].dts! - 90000);
  for (const p of video) v.push(p);
  const o = v.take(false);
  const file = join(OUT, `ra-${tag}.mp4`);
  writeFileSync(file, concatBytes([o.init!, o.segment!]));
  return { file, stats: v.fixStats };
}

const strictErrors = (file: string) =>
  run('ffmpeg', ['-v', 'error', '-err_detect', 'explode', '-i', file, '-f', 'null', '-']).trim();

describe.skipIf(!existsSync(SAMPLE))('random access on the local Blu-ray sample', () => {
  it('output from a mid-file start is bit-exact with continuous decoding', () => {
    const { file, stats } = remuxFrom(Math.floor((26 / 1416) * fileSize(SAMPLE)), 60 << 20, 'exact');
    expect(stats.idrInserted).toBeGreaterThan(5);
    expect(strictErrors(file)).toBe('');
    const hashes = (s: string) => s.split('\n').filter((l) => /^\d/.test(l)).map((l) => l.split(',').pop()!.trim());
    const ours = hashes(run('ffmpeg', ['-v', 'error', '-i', file, '-f', 'framemd5', '-']));
    const truth = new Set(hashes(run('ffmpeg', ['-v', 'error', '-i', SAMPLE, '-t', '60', '-map', '0:v', '-f', 'framemd5', '-'])));
    expect(ours.length).toBeGreaterThan(400);
    expect(ours.filter((h) => !truth.has(h))).toEqual([]);
  });

  it('a strict decoder can start at 12 positions spread over the file', () => {
    const size = fileSize(SAMPLE);
    for (let i = 0; i < 12; i++) {
      const start = Math.floor(((i + 0.37) / 12) * size);
      const { file } = remuxFrom(start, 10 << 20, `pos${i}`);
      expect(strictErrors(file), `start ${start}`).toBe('');
    }
  });
});
