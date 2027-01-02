import { describe, it, expect, beforeAll } from 'vitest';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { AacRemuxer, LpcmRemuxer, VideoRemuxer, concatBytes } from '../../src/remux/remuxer';
import { demuxFile, ensureFixture, FIXTURE, FIXTURE_AAC, OUT, run, SAMPLE } from './helpers';

function remux(file: string, length = Infinity, tag: string) {
  const { tracks, packets } = demuxFile(file, 0, length);
  const video = tracks.find((t) => t.kind === 'video')!;
  const audio = tracks.find((t) => t.kind === 'audio')!;
  const firstVideo = packets.find((p) => p.pid === video.pid)!;
  const origin = Math.min(firstVideo.dts!, packets.find((p) => p.pid === audio.pid)!.pts!);
  const v = new VideoRemuxer(origin);
  const a = audio.codec === 'lpcm' ? new LpcmRemuxer(origin) : new AacRemuxer(origin);
  const vParts: Uint8Array[] = [];
  const aParts: Uint8Array[] = [];
  let mime = { video: '', audio: '' };
  packets.forEach((p, i) => {
    if (p.pid === video.pid) v.push(p);
    else if (p.pid === audio.pid) a.push(p);
    if (i % 500 === 499) {
      const vo = v.take();
      const ao = a.take();
      for (const [o, parts, k] of [[vo, vParts, 'video'], [ao, aParts, 'audio']] as const) {
        if (o.init) {
          parts.push(o.init);
          mime = { ...mime, [k]: o.mime };
        }
        if (o.segment) parts.push(o.segment);
      }
    }
  });
  const vo = v.take(true);
  const ao = a.take(true);
  if (vo.init) vParts.push(vo.init);
  if (vo.segment) vParts.push(vo.segment);
  if (ao.init) aParts.push(ao.init);
  if (ao.segment) aParts.push(ao.segment);
  if (vo.mime) mime.video = vo.mime;
  if (ao.mime) mime.audio = ao.mime;
  const vFile = join(OUT, `${tag}-video.mp4`);
  const aFile = join(OUT, `${tag}-audio.mp4`);
  writeFileSync(vFile, concatBytes(vParts));
  writeFileSync(aFile, concatBytes(aParts));
  return { tracks, vFile, aFile, mime, audioPid: audio.pid };
}

describe('synthetic fixture', () => {
  let r: ReturnType<typeof remux>;
  beforeAll(() => {
    ensureFixture();
    r = remux(FIXTURE, Infinity, 'synthetic');
  });

  it('finds H.264 + 2 LPCM tracks', () => {
    expect(r.tracks.map((t) => t.codec)).toEqual(['h264', 'lpcm', 'lpcm']);
    expect(r.mime.video).toMatch(/^video\/mp4; codecs="avc1\.64/);
    expect(r.mime.audio).toBe('audio/mp4; codecs="flac"');
  });

  it('video decodes without errors and keeps every frame', () => {
    const errors = run('ffmpeg', ['-v', 'error', '-i', r.vFile, '-f', 'null', '-']);
    expect(errors.trim()).toBe('');
    const frames = run('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', r.vFile]);
    const original = run('ffprobe', ['-v', 'error', '-count_frames', '-select_streams', 'v', '-show_entries', 'stream=nb_read_frames', '-of', 'csv=p=0', FIXTURE]);
    expect(Number(frames)).toBe(Number(original));
  });

  it('audio is bit-identical to the source LPCM', () => {
    const md5 = (args: string[]) => run('ffmpeg', ['-v', 'error', ...args, '-f', 'md5', '-']).trim();
    const out = md5(['-i', r.aFile, '-map', '0:a', '-c:a', 'pcm_s16le']);
    const src = md5(['-i', FIXTURE, '-map', '0:a:0', '-c:a', 'pcm_s16le']);
    expect(out).toBe(src);
  });
});

describe('AAC variant (x264 + AAC in m2ts mode, as made by make-variants)', () => {
  let r: ReturnType<typeof remux>;
  beforeAll(() => {
    ensureFixture();
    r = remux(FIXTURE_AAC, Infinity, 'synthetic-aac');
  });

  it('finds H.264 + 2 private-data (AAC) tracks', () => {
    expect(r.tracks.map((t) => t.codec)).toEqual(['h264', 'private', 'private']);
    expect(r.mime.audio).toBe('audio/mp4; codecs="mp4a.40.2"');
  });

  it('audio decodes to the same PCM as the source AAC', () => {
    expect(run('ffmpeg', ['-v', 'error', '-i', r.aFile, '-f', 'null', '-']).trim()).toBe('');
    const md5 = (args: string[]) => run('ffmpeg', ['-v', 'error', ...args, '-f', 'md5', '-']).trim();
    const out = md5(['-i', r.aFile, '-map', '0:a', '-c:a', 'pcm_s16le']);
    const src = md5(['-i', FIXTURE_AAC, '-map', '0:a:0', '-c:a', 'pcm_s16le']);
    expect(out).toBe(src);
  });

  it('video decodes without errors', () => {
    expect(run('ffmpeg', ['-v', 'error', '-i', r.vFile, '-f', 'null', '-']).trim()).toBe('');
  });
});

describe.skipIf(!existsSync(SAMPLE))('local Blu-ray sample (first 40 MB)', () => {
  it('remuxes video and audio without decode errors', () => {
    const r = remux(SAMPLE, 40 << 20, 'sample');
    expect(r.tracks.filter((t) => t.kind === 'audio')).toHaveLength(2);
    expect(r.tracks.filter((t) => t.kind === 'subtitle')).toHaveLength(3);
    expect(run('ffmpeg', ['-v', 'error', '-i', r.vFile, '-f', 'null', '-']).trim()).toBe('');
    expect(run('ffmpeg', ['-v', 'error', '-i', r.aFile, '-f', 'null', '-']).trim()).toBe('');
  });
});
