import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, openSync, readSync, closeSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { TsDemuxer, type PesPacket, type TsTrack } from '../../src/ts/demuxer';

export const ROOT = resolve(__dirname, '..', '..');
export const FIXTURE = join(ROOT, 'test', 'fixtures', 'synthetic.m2ts');
export const FIXTURE_AAC = join(ROOT, 'test', 'fixtures', 'synthetic [240p].m2ts');
export const SAMPLE = join(ROOT, 'samples', 'EP1.m2ts');
export const OUT = join(ROOT, 'test-results', 'unit');
mkdirSync(OUT, { recursive: true });

export function ensureFixture(): void {
  if (!existsSync(FIXTURE) || !existsSync(FIXTURE_AAC)) execFileSync('node', [join(ROOT, 'tools', 'make-fixtures.mjs')], { stdio: 'inherit' });
}

export function readRange(file: string, start: number, length: number): Uint8Array {
  const fd = openSync(file, 'r');
  try {
    const buf = Buffer.alloc(length);
    const n = readSync(fd, buf, 0, length, start);
    return new Uint8Array(buf.buffer, buf.byteOffset, n);
  } finally {
    closeSync(fd);
  }
}

export function fileSize(file: string): number {
  return statSync(file).size;
}

/** Demuxes `length` bytes of `file` from `start` in 1 MiB chunks. */
export function demuxFile(file: string, start = 0, length = Infinity): { tracks: TsTrack[]; packets: PesPacket[] } {
  const d = new TsDemuxer();
  const packets: PesPacket[] = [];
  d.onPes = (p) => packets.push({ ...p, data: p.data.slice() });
  d.reset(start);
  const end = Math.min(fileSize(file), start + length);
  for (let pos = start; pos < end; pos += 1 << 20) d.push(readRange(file, pos, Math.min(1 << 20, end - pos)));
  d.flush();
  return { tracks: d.tracks, packets };
}

/** Runs a command and returns stdout + stderr (ffmpeg reports decode errors on stderr). */
export function run(cmd: string, args: string[]): string {
  const r = spawnSync(cmd, args, { encoding: 'utf8', maxBuffer: 64 << 20 });
  if (r.error) throw r.error;
  return (r.stdout ?? '') + (r.stderr ?? '');
}
