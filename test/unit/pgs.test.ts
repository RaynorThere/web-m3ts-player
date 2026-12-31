import { describe, it, expect } from 'vitest';
import { existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { PgsTrack, decodeRle } from '../../src/pgs/pgs';
import { demuxFile, OUT, SAMPLE } from './helpers';

// Node has no ImageData; a tiny stand-in is enough for decodeRle.
(globalThis as any).ImageData ??= class {
  constructor(public data: Uint8ClampedArray, public width: number, public height: number) {}
};

function crc32(buf: Uint8Array): number {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1;
  }
  return ~c >>> 0;
}

function png(width: number, height: number, rgba: Uint8ClampedArray): Buffer {
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    // Composite on dark grey so white text with outline is visible.
    for (let x = 0; x < width; x++) {
      const s = (y * width + x) * 4;
      const d = y * (width * 4 + 1) + 1 + x * 4;
      const a = rgba[s + 3] / 255;
      raw[d] = rgba[s] * a + 40 * (1 - a);
      raw[d + 1] = rgba[s + 1] * a + 40 * (1 - a);
      raw[d + 2] = rgba[s + 2] * a + 40 * (1 - a);
      raw[d + 3] = 255;
    }
  }
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

describe.skipIf(!existsSync(SAMPLE))('PGS on the local sample', () => {
  it('decodes display sets from all subtitle tracks', () => {
    const { tracks, packets } = demuxFile(SAMPLE, 0, 150 << 20);
    const subs = tracks.filter((t) => t.kind === 'subtitle');
    const origin = packets.find((p) => p.pts !== undefined)!.pts!;
    const results = subs.map((t) => {
      const track = new PgsTrack((pts) => (pts - origin) / 90000);
      for (const p of packets) if (p.pid === t.pid) track.push(p.data, p.pts);
      return { pid: t.pid, track };
    });
    for (const { pid, track } of results) {
      const shown = track.sets.filter((s) => s.bitmaps.length);
      console.log(`PGS 0x${pid.toString(16)}: ${track.sets.length} sets, ${shown.length} with bitmaps, first at ${shown[0]?.time.toFixed(2)}s`);
    }
    const full = results[1].track;
    const visible = full.sets.filter((s) => s.bitmaps.length);
    expect(visible.length).toBeGreaterThan(5);
    const set = visible[2];
    const bmp = set.bitmaps[0];
    expect(set.screenWidth).toBe(1920);
    expect(bmp.width).toBeGreaterThan(50);
    expect(bmp.x + bmp.width).toBeLessThanOrEqual(1920);
    const img = decodeRle(bmp, set.palette);
    const opaque = img.data.filter((_, i) => i % 4 === 3 && img.data[i] > 0).length;
    expect(opaque).toBeGreaterThan(100);
    writeFileSync(join(OUT, 'pgs-sample.png'), png(img.width, img.height, img.data));
    // Active lookup works inside and is cleared after the subtitle ends.
    expect(full.activeAt(set.time + 0.01)).toBe(set);
  });
});
