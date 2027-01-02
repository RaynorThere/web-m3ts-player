/**
 * Incremental MPEG-TS / BDAV M2TS demuxer.
 *
 * Feed arbitrary byte chunks (in file order) with `push()`; complete PES packets are reported
 * through `onPes`. Handles both 188-byte TS packets and 192-byte M2TS packets (4-byte
 * TP_extra_header prefix), PAT/PMT parsing and PTS/DTS extraction.
 */

export const enum StreamType {
  Mpeg2Video = 0x02,
  H264 = 0x1b,
  Hevc = 0x24,
  Vc1 = 0xea,
  Lpcm = 0x80,
  Ac3 = 0x81,
  Dts = 0x82,
  TrueHd = 0x83,
  Eac3 = 0x84,
  DtsHdHra = 0x85,
  DtsHdMa = 0x86,
  Eac3Secondary = 0xa1,
  DtsHdSecondary = 0xa2,
  Aac = 0x0f,
  Mpeg1Audio = 0x03,
  Mpeg2Audio = 0x04,
  Pgs = 0x90,
  TextSubtitle = 0x92,
}

export type TrackKind = 'video' | 'audio' | 'subtitle' | 'other';

export interface TsTrack {
  pid: number;
  streamType: number;
  kind: TrackKind;
  codec: string;
  language?: string;
}

export interface PesPacket {
  pid: number;
  /** 90 kHz, unwrapped (may exceed 2^33). */
  pts?: number;
  dts?: number;
  data: Uint8Array;
  /** Byte offset (in the source) of the TS packet that started this PES. */
  offset: number;
}

const CODECS: Record<number, [TrackKind, string]> = {
  0x02: ['video', 'mpeg2video'],
  0x1b: ['video', 'h264'],
  0x24: ['video', 'hevc'],
  0xea: ['video', 'vc1'],
  0x80: ['audio', 'lpcm'],
  0x81: ['audio', 'ac3'],
  0x82: ['audio', 'dts'],
  0x83: ['audio', 'truehd'],
  0x84: ['audio', 'eac3'],
  0x85: ['audio', 'dts-hd-hra'],
  0x86: ['audio', 'dts-hd-ma'],
  0xa1: ['audio', 'eac3'],
  0xa2: ['audio', 'dts-hd'],
  0x0f: ['audio', 'aac'],
  // PES private data: ffmpeg's m2ts mode stores AAC this way, without descriptors. The engine
  // checks the payload (ADTS) before offering such a track.
  0x06: ['audio', 'private'],
  0x03: ['audio', 'mp2'],
  0x04: ['audio', 'mp2'],
  0x90: ['subtitle', 'pgs'],
  0x92: ['subtitle', 'text'],
};

export function describeStream(streamType: number): [TrackKind, string] {
  return CODECS[streamType] ?? ['other', `0x${streamType.toString(16)}`];
}

interface PesAssembly {
  chunks: Uint8Array[];
  length: number;
  /** Expected total length (header included) or 0 when unbounded. */
  expected: number;
  offset: number;
}

/** Detects the packet size (188 or 192) and the offset of the first sync byte in `buf`. */
export function detectPacketLayout(buf: Uint8Array): { size: 188 | 192; syncOffset: number } | null {
  for (const size of [192, 188] as const) {
    const prefix = size === 192 ? 4 : 0;
    for (let start = 0; start < size && start + size * 4 < buf.length; start++) {
      let ok = true;
      for (let i = 0; i < 5 && ok; i++) {
        const p = start + i * size + prefix;
        if (p >= buf.length) break;
        ok = buf[p] === 0x47;
      }
      if (ok) return { size, syncOffset: start };
    }
  }
  return null;
}

export class TsDemuxer {
  tracks: TsTrack[] = [];
  /** Called once PMT is known (and again if it changes). */
  onTracks?: (tracks: TsTrack[]) => void;
  onPes?: (pes: PesPacket) => void;
  /** PIDs whose PES should be assembled. `null` = all elementary streams from the PMT. */
  pidFilter: Set<number> | null = null;

  private packetSize: 188 | 192 | 0 = 0;
  private pending: Uint8Array | null = null;
  /** Source byte offset of the first byte of the next pushed chunk. */
  private position = 0;
  private pmtPids = new Set<number>();
  private pes = new Map<number, PesAssembly>();
  private lastTs = new Map<number, number>();
  private pmtSignature = '';

  /** Start (or restart, e.g. after a seek) at `position` in the source. Keeps PMT knowledge. */
  reset(position = 0): void {
    this.pending = null;
    this.position = position;
    this.pes.clear();
    this.lastTs.clear();
    if (this.packetSize) this.resync = true;
  }

  private resync = true;

  push(chunk: Uint8Array): void {
    let buf = chunk;
    let base = this.position;
    if (this.pending) {
      const merged = new Uint8Array(this.pending.length + chunk.length);
      merged.set(this.pending);
      merged.set(chunk, this.pending.length);
      base -= this.pending.length;
      buf = merged;
      this.pending = null;
    }
    this.position += chunk.length;

    let i = 0;
    if (this.resync || !this.packetSize) {
      const layout = detectPacketLayout(buf);
      if (!layout) {
        // Not enough data to lock on; keep the tail for the next push.
        this.pending = buf.length > 4096 ? buf.subarray(buf.length - 4096) : buf;
        return;
      }
      this.packetSize = layout.size;
      i = layout.syncOffset;
      this.resync = false;
    }

    const size = this.packetSize;
    const prefix = size === 192 ? 4 : 0;
    while (i + size <= buf.length) {
      const p = i + prefix;
      if (buf[p] !== 0x47) {
        // Lost sync: search forward.
        const layout = detectPacketLayout(buf.subarray(i));
        if (!layout) {
          i = buf.length - (buf.length - i) % size;
          break;
        }
        i += layout.syncOffset;
        continue;
      }
      this.packet(buf, p, base + i);
      i += size;
    }
    if (i < buf.length) this.pending = buf.slice(i);
  }

  /** Flush PES packets still being assembled (e.g. at end of file). */
  flush(): void {
    for (const pid of [...this.pes.keys()]) this.emit(pid);
  }

  private packet(buf: Uint8Array, p: number, offset: number): void {
    const pusi = (buf[p + 1] & 0x40) !== 0;
    const pid = ((buf[p + 1] & 0x1f) << 8) | buf[p + 2];
    const afc = (buf[p + 3] >> 4) & 0x3;
    let payload = p + 4;
    if (afc & 0x2) payload += 1 + buf[p + 4];
    if (!(afc & 0x1)) return;
    const end = p + 188;
    if (payload >= end) return;

    if (pid === 0) {
      if (pusi) this.parsePat(buf.subarray(payload, end));
      return;
    }
    if (this.pmtPids.has(pid)) {
      if (pusi) this.parsePmt(buf.subarray(payload, end));
      return;
    }
    if (this.pidFilter ? !this.pidFilter.has(pid) : !this.tracks.some((t) => t.pid === pid)) return;

    let asm = this.pes.get(pid);
    if (pusi) {
      if (asm) this.emit(pid);
      const data = buf.subarray(payload, end);
      if (data[0] !== 0 || data[1] !== 0 || data[2] !== 1) return;
      const len = (data[4] << 8) | data[5];
      asm = { chunks: [data.slice()], length: data.length, expected: len ? len + 6 : 0, offset };
      this.pes.set(pid, asm);
    } else if (asm) {
      const data = buf.subarray(payload, end);
      asm.chunks.push(data.slice());
      asm.length += data.length;
    } else {
      return;
    }
    if (asm.expected && asm.length >= asm.expected) this.emit(pid);
  }

  private emit(pid: number): void {
    const asm = this.pes.get(pid);
    this.pes.delete(pid);
    if (!asm || !this.onPes) return;
    const total = asm.expected ? Math.min(asm.expected, asm.length) : asm.length;
    let raw: Uint8Array;
    if (asm.chunks.length === 1) raw = asm.chunks[0].subarray(0, total);
    else {
      raw = new Uint8Array(asm.length);
      let o = 0;
      for (const c of asm.chunks) {
        raw.set(c, o);
        o += c.length;
      }
      raw = raw.subarray(0, total);
    }
    if (raw.length < 9) return;
    const flags = raw[7];
    const headerLen = raw[8];
    let pts: number | undefined;
    let dts: number | undefined;
    if (flags & 0x80) pts = this.unwrap(pid, readTimestamp(raw, 9));
    if ((flags & 0xc0) === 0xc0) dts = this.unwrap(pid, readTimestamp(raw, 14));
    const data = raw.subarray(9 + headerLen);
    this.onPes({ pid, pts, dts: dts ?? pts, data, offset: asm.offset });
  }

  /** Unwraps the 33-bit timestamp relative to the previous one on the same PID. */
  private unwrap(pid: number, ts: number): number {
    const prev = this.lastTs.get(pid);
    if (prev !== undefined) {
      const wrap = 2 ** 33;
      while (ts - prev > wrap / 2) ts -= wrap;
      while (prev - ts > wrap / 2) ts += wrap;
    }
    this.lastTs.set(pid, ts);
    return ts;
  }

  private parsePat(d: Uint8Array): void {
    const s = 1 + d[0];
    if (d[s] !== 0x00) return;
    const sectionLength = ((d[s + 1] & 0x0f) << 8) | d[s + 2];
    const end = Math.min(s + 3 + sectionLength - 4, d.length);
    for (let i = s + 8; i + 4 <= end; i += 4) {
      const program = (d[i] << 8) | d[i + 1];
      const pid = ((d[i + 2] & 0x1f) << 8) | d[i + 3];
      if (program !== 0) this.pmtPids.add(pid);
    }
  }

  private parsePmt(d: Uint8Array): void {
    const s = 1 + d[0];
    if (d[s] !== 0x02) return;
    const sectionLength = ((d[s + 1] & 0x0f) << 8) | d[s + 2];
    const end = Math.min(s + 3 + sectionLength - 4, d.length);
    const programInfoLength = ((d[s + 10] & 0x0f) << 8) | d[s + 11];
    const tracks: TsTrack[] = [];
    for (let i = s + 12 + programInfoLength; i + 5 <= end; ) {
      const streamType = d[i];
      const pid = ((d[i + 1] & 0x1f) << 8) | d[i + 2];
      const esInfoLength = ((d[i + 3] & 0x0f) << 8) | d[i + 4];
      let language: string | undefined;
      let [kind, codec] = describeStream(streamType);
      for (let j = i + 5; j + 2 <= i + 5 + esInfoLength; j += 2 + d[j + 1]) {
        if (d[j] === 0x0a && d[j + 1] >= 3) {
          language = String.fromCharCode(d[j + 2], d[j + 3], d[j + 4]).replace(/\0/g, '').trim() || undefined;
        }
        // DVB subtitles / teletext / VBI in private data are not audio.
        if (streamType === 0x06 && (d[j] === 0x59 || d[j] === 0x56 || d[j] === 0x45)) kind = 'other';
      }
      if (kind !== 'other') tracks.push({ pid, streamType, kind, codec, language });
      i += 5 + esInfoLength;
    }
    const sig = tracks.map((t) => `${t.pid}:${t.streamType}`).join(',');
    if (sig === this.pmtSignature) return;
    this.pmtSignature = sig;
    this.tracks = tracks;
    this.onTracks?.(tracks);
  }
}

export function readTimestamp(b: Uint8Array, o: number): number {
  return (
    (b[o] & 0x0e) * 2 ** 29 +
    b[o + 1] * 2 ** 22 +
    ((b[o + 2] & 0xfe) << 14) +
    (b[o + 3] << 7) +
    (b[o + 4] >> 1)
  );
}
