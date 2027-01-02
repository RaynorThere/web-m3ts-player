/** Fragmented MP4 (ISO BMFF) writer for single-track init and media segments. */

type Part = Uint8Array | number[];

function concat(parts: Part[]): Uint8Array {
  const len = parts.reduce((a, p) => a + p.length, 0);
  const out = new Uint8Array(len);
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}

const u16 = (n: number) => [(n >> 8) & 0xff, n & 0xff];
const u32 = (n: number) => [(n >>> 24) & 0xff, (n >>> 16) & 0xff, (n >>> 8) & 0xff, n & 0xff];
const u64 = (n: number) => [...u32(Math.floor(n / 2 ** 32)), ...u32(n >>> 0)];
const str = (s: string) => Array.from(s, (c) => c.charCodeAt(0));
const zeros = (n: number) => new Array<number>(n).fill(0);

export function box(type: string, ...parts: Part[]): Uint8Array {
  const body = concat(parts);
  return concat([u32(body.length + 8), str(type), body]);
}

function fullBox(type: string, version: number, flags: number, ...parts: Part[]): Uint8Array {
  return box(type, [version, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff], ...parts);
}

const MATRIX = [...u32(0x00010000), ...zeros(12), ...u32(0x00010000), ...zeros(12), ...u32(0x40000000)];

export type TrackConfig =
  | { kind: 'video'; timescale: number; width: number; height: number; avcC: Uint8Array; sarNum?: number; sarDen?: number }
  | { kind: 'audio'; timescale: number; channels: number; sampleRate: number; bitsPerSample: number; flacStreamInfo: Uint8Array }
  | { kind: 'audio'; timescale: number; channels: number; sampleRate: number; aacConfig: Uint8Array };

const TRACK_ID = 1;

function sampleEntry(t: TrackConfig): Uint8Array {
  if (t.kind === 'video') {
    const children = [box('avcC', t.avcC)];
    if (t.sarNum && t.sarDen && t.sarNum !== t.sarDen) children.push(box('pasp', u32(t.sarNum), u32(t.sarDen)));
    return box(
      'avc1',
      zeros(6), u16(1), // reserved, data_reference_index
      zeros(16), // pre_defined/reserved
      u16(t.width), u16(t.height),
      u32(0x00480000), u32(0x00480000), // 72 dpi
      u32(0), u16(1), // reserved, frame_count
      zeros(32), // compressorname
      u16(0x0018), u16(0xffff),
      ...children,
    );
  }
  const audioEntry = (type: string, bitsPerSample: number, child: Uint8Array) =>
    box(
      type,
      zeros(6), u16(1),
      zeros(8),
      u16(t.channels), u16(bitsPerSample),
      u16(0), u16(0),
      u32(t.sampleRate <= 0xffff ? t.sampleRate << 16 : 0),
      child,
    );
  if ('aacConfig' in t) return audioEntry('mp4a', 16, esds(t.aacConfig));
  const dfLa = fullBox('dfLa', 0, 0, [0x80, 0, 0, 34], t.flacStreamInfo); // last block, STREAMINFO, len 34
  return audioEntry('fLaC', t.bitsPerSample, dfLa);
}

/** MPEG-4 elementary stream descriptor for AAC (ISO/IEC 14496-1). */
function esds(asc: Uint8Array): Uint8Array {
  const descriptor = (tag: number, ...parts: Part[]) => {
    const body = concat(parts);
    return concat([[tag, body.length], body]);
  };
  const decoderSpecific = descriptor(0x05, asc);
  // objectTypeIndication 0x40 = MPEG-4 audio; streamType 5 (audio) << 2 | upStream 0 | reserved 1.
  const decoderConfig = descriptor(0x04, [0x40, 0x15], [0, 0, 0], u32(0), u32(0), decoderSpecific);
  const sl = descriptor(0x06, [0x02]);
  return fullBox('esds', 0, 0, descriptor(0x03, u16(1), [0], decoderConfig, sl));
}

export function initSegment(t: TrackConfig): Uint8Array {
  const isVideo = t.kind === 'video';
  const ftyp = box('ftyp', str('isom'), u32(0x200), str('isom'), str('iso6'), str('mp41'));
  const mvhd = fullBox('mvhd', 0, 0, u32(0), u32(0), u32(1000), u32(0), u32(0x00010000), u16(0x0100), zeros(10), MATRIX, zeros(24), u32(TRACK_ID + 1));
  const tkhd = fullBox(
    'tkhd', 0, 3,
    u32(0), u32(0), u32(TRACK_ID), u32(0), u32(0), zeros(8),
    u16(0), u16(0), u16(isVideo ? 0 : 0x0100), u16(0),
    MATRIX,
    u32(isVideo ? t.width << 16 : 0), u32(isVideo ? t.height << 16 : 0),
  );
  const mdhd = fullBox('mdhd', 0, 0, u32(0), u32(0), u32(t.timescale), u32(0), u16(0x55c4), u16(0));
  const hdlr = fullBox('hdlr', 0, 0, u32(0), str(isVideo ? 'vide' : 'soun'), zeros(12), str(isVideo ? 'VideoHandler' : 'SoundHandler'), [0]);
  const mediaHeader = isVideo ? fullBox('vmhd', 0, 1, zeros(8)) : fullBox('smhd', 0, 0, zeros(4));
  const dinf = box('dinf', fullBox('dref', 0, 0, u32(1), fullBox('url ', 0, 1)));
  const stbl = box(
    'stbl',
    fullBox('stsd', 0, 0, u32(1), sampleEntry(t)),
    fullBox('stts', 0, 0, u32(0)),
    fullBox('stsc', 0, 0, u32(0)),
    fullBox('stsz', 0, 0, u32(0), u32(0)),
    fullBox('stco', 0, 0, u32(0)),
  );
  const trak = box('trak', tkhd, box('mdia', mdhd, hdlr, box('minf', mediaHeader, dinf, stbl)));
  const mvex = box('mvex', fullBox('trex', 0, 0, u32(TRACK_ID), u32(1), u32(0), u32(0), u32(0)));
  return concat([ftyp, box('moov', mvhd, trak, mvex)]);
}

export interface Sample {
  data: Uint8Array;
  duration: number;
  /** Composition time offset (pts - dts), in track timescale. */
  cts?: number;
  keyframe: boolean;
}

const SYNC_FLAGS = 0x02000000;
const NON_SYNC_FLAGS = 0x01010000;

/** One moof+mdat for a run of samples starting at `baseTime` (decode time, track timescale). */
export function mediaSegment(sequence: number, baseTime: number, samples: Sample[], withCts: boolean): Uint8Array {
  const trunFlags = 0x000001 | 0x000100 | 0x000200 | 0x000400 | (withCts ? 0x000800 : 0);
  const entrySize = withCts ? 16 : 12;
  const trunSize = 12 + 8 + samples.length * entrySize;
  const tfhd = fullBox('tfhd', 0, 0x020000, u32(TRACK_ID));
  const tfdt = fullBox('tfdt', 1, 0, u64(Math.max(0, Math.round(baseTime))));
  const mfhd = fullBox('mfhd', 0, 0, u32(sequence));
  const moofSize = 8 + mfhd.length + 8 + tfhd.length + tfdt.length + trunSize;
  const dataOffset = moofSize + 8;

  const trun = new Uint8Array(trunSize);
  const v = new DataView(trun.buffer);
  v.setUint32(0, trunSize);
  trun.set(str('trun'), 4);
  v.setUint32(8, (1 << 24) | trunFlags); // version 1: signed composition offsets
  v.setUint32(12, samples.length);
  v.setInt32(16, dataOffset);
  let o = 20;
  let mdatSize = 8;
  for (const s of samples) {
    v.setUint32(o, Math.max(0, Math.round(s.duration)));
    v.setUint32(o + 4, s.data.length);
    v.setUint32(o + 8, s.keyframe ? SYNC_FLAGS : NON_SYNC_FLAGS);
    if (withCts) v.setInt32(o + 12, Math.round(s.cts ?? 0));
    o += entrySize;
    mdatSize += s.data.length;
  }
  const traf = box('traf', tfhd, tfdt, trun);
  const moof = box('moof', mfhd, traf);

  const out = new Uint8Array(moof.length + mdatSize);
  out.set(moof, 0);
  const mv = new DataView(out.buffer);
  mv.setUint32(moof.length, mdatSize);
  out.set(str('mdat'), moof.length + 4);
  let p = moof.length + 8;
  for (const s of samples) {
    out.set(s.data, p);
    p += s.data.length;
  }
  return out;
}
