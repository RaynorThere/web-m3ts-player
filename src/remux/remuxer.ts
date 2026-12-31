/**
 * Turns demuxed PES packets into fragmented-MP4 segments for MSE:
 * one video SourceBuffer (H.264 passthrough) and one audio SourceBuffer (LPCM → FLAC).
 */

import { H264Parser, avcCodecString, buildAvcC, toLengthPrefixed, type AccessUnit } from '../codec/h264';
import { parseLpcmHeader, lpcmSampleCount, type LpcmFormat } from '../codec/lpcm';
import { lpcmToFlacFrame, streamInfo } from '../codec/flac';
import { initSegment, mediaSegment, type Sample } from '../mp4/fmp4';
import type { PesPacket } from '../ts/demuxer';

export const VIDEO_TIMESCALE = 90000;

export function concatBytes(parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((a, p) => a + p.length, 0));
  let o = 0;
  for (const p of parts) {
    out.set(p, o);
    o += p.length;
  }
  return out;
}
/** Default frame duration (23.976 fps) used only when the next frame is unknown. */
const FALLBACK_FRAME_TICKS = 3754;

export interface Output {
  /** New init segment to append before `segment` (codec config changed). */
  init?: Uint8Array;
  mime?: string;
  segment?: Uint8Array;
  /** Presentation range covered by `segment`, seconds on the media timeline. */
  start?: number;
  end?: number;
}

export class VideoRemuxer {
  private parser = new H264Parser();
  private pending: AccessUnit[] = [];
  private emittedConfig = -1;
  private seq = 1;
  private needKeyframe = true;

  /** `origin` (90 kHz) maps to media time 0. */
  constructor(private origin: number) {}

  reset(): void {
    this.pending = [];
    this.needKeyframe = true;
  }

  push(pes: PesPacket): void {
    if (pes.pts === undefined) return;
    const au = this.parser.parse(pes.data, pes.pts, pes.dts ?? pes.pts);
    if (!au) return;
    if (this.needKeyframe) {
      if (!au.keyframe) return;
      this.needKeyframe = false;
    }
    this.pending.push(au);
  }

  get bufferedFrames(): number {
    return this.pending.length;
  }

  /** Emits all complete samples (the last AU is held back to know its duration unless `final`). */
  take(final = false): Output {
    const out: Output = {};
    const sps = this.parser.sps;
    if (!sps || this.pending.length === 0) return out;
    if (this.emittedConfig !== this.parser.configVersion) {
      out.init = initSegment({
        kind: 'video',
        timescale: VIDEO_TIMESCALE,
        width: sps.width,
        height: sps.height,
        sarNum: sps.sarNum,
        sarDen: sps.sarDen,
        avcC: buildAvcC(sps, this.parser.pps),
      });
      out.mime = `video/mp4; codecs="${avcCodecString(sps)}"`;
      this.emittedConfig = this.parser.configVersion;
    }
    const count = final ? this.pending.length : this.pending.length - 1;
    if (count <= 0) return out;
    const units = this.pending.splice(0, count);
    const samples: Sample[] = units.map((au, i) => {
      const next = units[i + 1] ?? this.pending[0];
      return {
        data: toLengthPrefixed(au.nals),
        duration: next ? next.dts - au.dts : FALLBACK_FRAME_TICKS,
        cts: au.pts - au.dts,
        keyframe: au.keyframe,
      };
    });
    const base = units[0].dts - this.origin;
    out.segment = mediaSegment(this.seq++, base, samples, true);
    const ptsList = units.map((u) => u.pts - this.origin);
    out.start = Math.min(...ptsList) / VIDEO_TIMESCALE;
    out.end = (Math.max(...ptsList) + FALLBACK_FRAME_TICKS) / VIDEO_TIMESCALE;
    return out;
  }
}

export class LpcmRemuxer {
  format?: LpcmFormat;
  private frames: { data: Uint8Array; samples: number; index: number }[] = [];
  private emittedFormat = '';
  private seq = 1;

  constructor(private origin: number) {}

  reset(): void {
    this.frames = [];
  }

  push(pes: PesPacket): void {
    if (pes.pts === undefined) return;
    const fmt = parseLpcmHeader(pes.data);
    if (!fmt) return;
    this.format = fmt;
    const samples = lpcmSampleCount(pes.data, fmt);
    if (samples <= 0) return;
    const rel = pes.pts - this.origin;
    if (rel < 0) return;
    const index = Math.round((rel * fmt.sampleRate) / VIDEO_TIMESCALE);
    this.frames.push({ data: lpcmToFlacFrame(pes.data.subarray(4), fmt, samples, index), samples, index });
  }

  take(): Output {
    const out: Output = {};
    const fmt = this.format;
    if (!fmt || this.frames.length === 0) return out;
    const key = `${fmt.channels}/${fmt.sampleRate}/${fmt.bitsPerSample}`;
    if (key !== this.emittedFormat) {
      out.init = initSegment({
        kind: 'audio',
        timescale: fmt.sampleRate,
        channels: fmt.channels,
        sampleRate: fmt.sampleRate,
        bitsPerSample: fmt.bitsPerSample,
        flacStreamInfo: streamInfo(fmt),
      });
      out.mime = 'audio/mp4; codecs="flac"';
      this.emittedFormat = key;
    }
    const frames = this.frames.splice(0);
    // Split into runs of contiguous frames: each run becomes its own moof/mdat with an exact base time.
    const parts: Uint8Array[] = [];
    let runStart = 0;
    for (let i = 1; i <= frames.length; i++) {
      const prev = frames[i - 1];
      const cur = frames[i];
      if (cur && Math.abs(cur.index - (prev.index + prev.samples)) <= 2) {
        cur.index = prev.index + prev.samples; // absorb PTS rounding jitter
        continue;
      }
      const run = frames.slice(runStart, i);
      parts.push(mediaSegment(this.seq++, run[0].index, run.map((f) => ({ data: f.data, duration: f.samples, keyframe: true })), false));
      runStart = i;
    }
    out.segment = parts.length === 1 ? parts[0] : concatBytes(parts);
    const last = frames[frames.length - 1];
    out.start = frames[0].index / fmt.sampleRate;
    out.end = (last.index + last.samples) / fmt.sampleRate;
    return out;
  }
}
