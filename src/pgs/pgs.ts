/**
 * Blu-ray PGS (HDMV Presentation Graphic Stream) subtitle decoder.
 * Display sets are kept compactly (RLE bitmaps + palette) and decoded to pixels only when shown.
 */

export interface PgsBitmap {
  x: number;
  y: number;
  width: number;
  height: number;
  rle: Uint8Array;
  crop?: { x: number; y: number; width: number; height: number };
}

export interface DisplaySet {
  /** Presentation time in seconds on the media timeline. */
  time: number;
  screenWidth: number;
  screenHeight: number;
  /** RGBA palette, 256 entries packed as 0xAABBGGRR (little-endian ImageData order). */
  palette: Uint32Array;
  bitmaps: PgsBitmap[];
}

interface ObjectState {
  width: number;
  height: number;
  chunks: Uint8Array[];
  rle?: Uint8Array;
}

interface Composition {
  objectId: number;
  x: number;
  y: number;
  crop?: { x: number; y: number; width: number; height: number };
}

const TRANSPARENT = new Uint32Array(256);

function ycbcrToRgba(y: number, cr: number, cb: number, a: number): number {
  // BT.709, limited range (HD Blu-ray).
  const yy = 1.164 * (y - 16);
  const clamp = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : Math.round(v));
  const r = clamp(yy + 1.793 * (cr - 128));
  const g = clamp(yy - 0.213 * (cb - 128) - 0.533 * (cr - 128));
  const b = clamp(yy + 2.112 * (cb - 128));
  return ((a << 24) | (b << 16) | (g << 8) | r) >>> 0;
}

export class PgsTrack {
  /** Display sets sorted by time. A set with no bitmaps clears the screen. */
  readonly sets: DisplaySet[] = [];
  private palettes = new Map<number, Uint32Array>();
  private objects = new Map<number, ObjectState>();
  private pcs?: { time: number; width: number; height: number; paletteId: number; comps: Composition[] };

  constructor(private toSeconds: (pts90k: number) => number) {}

  /** Discards partially received display set state (call after a seek). */
  resetPartial(): void {
    this.pcs = undefined;
  }

  push(data: Uint8Array, pts: number | undefined): void {
    let o = 0;
    while (o + 3 <= data.length) {
      const type = data[o];
      const len = (data[o + 1] << 8) | data[o + 2];
      const seg = data.subarray(o + 3, o + 3 + len);
      o += 3 + len;
      if (seg.length < len) break;
      switch (type) {
        case 0x16:
          if (pts !== undefined) this.onPcs(seg, pts);
          break;
        case 0x14:
          this.onPds(seg);
          break;
        case 0x15:
          this.onOds(seg);
          break;
        case 0x80:
          this.onEnd();
          break;
      }
    }
  }

  private onPcs(s: Uint8Array, pts: number): void {
    const width = (s[0] << 8) | s[1];
    const height = (s[2] << 8) | s[3];
    const state = s[7];
    const paletteId = s[9];
    const count = s[10];
    if (state & 0x80) {
      // Epoch start: all objects and palettes are reset.
      this.objects.clear();
      this.palettes.clear();
    }
    const comps: Composition[] = [];
    let p = 11;
    for (let i = 0; i < count && p + 8 <= s.length; i++) {
      const objectId = (s[p] << 8) | s[p + 1];
      const cropped = s[p + 3] & 0x80; // 0x40 is the "forced" flag
      const x = (s[p + 4] << 8) | s[p + 5];
      const y = (s[p + 6] << 8) | s[p + 7];
      p += 8;
      let crop: Composition['crop'];
      if (cropped && p + 8 <= s.length) {
        crop = { x: (s[p] << 8) | s[p + 1], y: (s[p + 2] << 8) | s[p + 3], width: (s[p + 4] << 8) | s[p + 5], height: (s[p + 6] << 8) | s[p + 7] };
        p += 8;
      }
      comps.push({ objectId, x, y, crop });
    }
    this.pcs = { time: this.toSeconds(pts), width, height, paletteId, comps };
  }

  private onPds(s: Uint8Array): void {
    const id = s[0];
    const palette = new Uint32Array(this.palettes.get(id) ?? TRANSPARENT);
    for (let p = 2; p + 5 <= s.length; p += 5) palette[s[p]] = ycbcrToRgba(s[p + 1], s[p + 2], s[p + 3], s[p + 4]);
    this.palettes.set(id, palette);
  }

  private onOds(s: Uint8Array): void {
    const id = (s[0] << 8) | s[1];
    const seq = s[3];
    if (seq & 0x80) {
      // First fragment: data_length(3) width(2) height(2) then RLE.
      const width = (s[7] << 8) | s[8];
      const height = (s[9] << 8) | s[10];
      this.objects.set(id, { width, height, chunks: [s.slice(11)] });
    } else {
      this.objects.get(id)?.chunks.push(s.slice(4));
    }
    const obj = this.objects.get(id);
    if (obj && seq & 0x40) {
      const total = obj.chunks.reduce((a, c) => a + c.length, 0);
      const rle = new Uint8Array(total);
      let o = 0;
      for (const c of obj.chunks) {
        rle.set(c, o);
        o += c.length;
      }
      obj.rle = rle;
      obj.chunks = [];
    }
  }

  private onEnd(): void {
    const pcs = this.pcs;
    this.pcs = undefined;
    if (!pcs) return;
    const bitmaps: PgsBitmap[] = [];
    for (const c of pcs.comps) {
      const obj = this.objects.get(c.objectId);
      if (!obj?.rle) continue;
      bitmaps.push({ x: c.x, y: c.y, width: obj.width, height: obj.height, rle: obj.rle, crop: c.crop });
    }
    const set: DisplaySet = {
      time: pcs.time,
      screenWidth: pcs.width,
      screenHeight: pcs.height,
      palette: this.palettes.get(pcs.paletteId) ?? TRANSPARENT,
      bitmaps,
    };
    this.insert(set);
  }

  private insert(set: DisplaySet): void {
    const sets = this.sets;
    let lo = 0;
    let hi = sets.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (sets[mid].time < set.time) lo = mid + 1;
      else hi = mid;
    }
    if (lo < sets.length && Math.abs(sets[lo].time - set.time) < 0.001) sets[lo] = set; // re-read after seek
    else sets.splice(lo, 0, set);
  }

  /** Display set visible at time `t` (seconds), or undefined. */
  activeAt(t: number): DisplaySet | undefined {
    const sets = this.sets;
    let lo = 0;
    let hi = sets.length - 1;
    let found = -1;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      if (sets[mid].time <= t) {
        found = mid;
        lo = mid + 1;
      } else hi = mid - 1;
    }
    if (found < 0) return undefined;
    const set = sets[found];
    // Guard against stale sets when a gap was never read (e.g. right after a long seek).
    if (t - set.time > 20) return undefined;
    return set.bitmaps.length ? set : undefined;
  }
}

/** Decodes a PGS RLE bitmap into RGBA pixels. */
export function decodeRle(bmp: PgsBitmap, palette: Uint32Array): ImageData {
  const { width, height, rle } = bmp;
  const pixels = new Uint32Array(width * height);
  let x = 0;
  let y = 0;
  let i = 0;
  const put = (color: number, count: number) => {
    const rgba = palette[color];
    const start = y * width + x;
    const n = Math.min(count, width - x);
    if (rgba) pixels.fill(rgba, start, start + n);
    x += n;
  };
  while (i < rle.length && y < height) {
    const b = rle[i++];
    if (b !== 0) {
      put(b, 1);
      continue;
    }
    const f = rle[i++];
    if (f === 0) {
      x = 0;
      y++;
      continue;
    }
    const kind = f >> 6;
    let len = f & 0x3f;
    if (kind & 1) len = (len << 8) | rle[i++];
    const color = kind & 2 ? rle[i++] : 0;
    put(color, len);
  }
  return new ImageData(new Uint8ClampedArray(pixels.buffer), width, height);
}
