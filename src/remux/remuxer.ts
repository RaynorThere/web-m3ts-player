/**
 * Turns demuxed PES packets into fragmented-MP4 segments for MSE:
 * one video SourceBuffer (H.264 passthrough) and one audio SourceBuffer (LPCM → FLAC).
 */

import { H264Parser, avcCodecString, buildAvcC, toLengthPrefixed, type AccessUnit } from '../codec/h264';
import { RandomAccessFixer } from '../codec/h264-rap';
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
  /** Presentation times (s) of keyframes in `segment`. */
  keyframes?: number[];
}

export class VideoRemuxer {
  private parser = new H264Parser();
  private fixer = new RandomAccessFixer();
  private fixerConfig = -1;
  /** Access units of the GOP being collected (decode order). */
  private gop: AccessUnit[] = [];
  /** True once a GOP has been emitted since the last reset (the decoder has reference state). */
  private continuous = false;
  private pending: AccessUnit[] = [];
  private emittedConfig = -1;
  private seq = 1;
  private needKeyframe = true;
  private minStartPts = -Infinity;

  /** `origin` (90 kHz) maps to media time 0. */
  constructor(private origin: number) {}

  /**
   * Restart after a discontinuity; output resumes at the first decodable keyframe with
   * pts >= `minStartPts` (90 kHz, absolute).
   */
  reset(minStartPts = -Infinity): void {
    this.gop = [];
    this.pending = [];
    this.needKeyframe = true;
    this.continuous = false;
    this.minStartPts = minStartPts;
  }

  push(pes: PesPacket): void {
    if (pes.pts === undefined) return;
    const au = this.parser.parse(pes.data, pes.pts, pes.dts ?? pes.pts);
    if (!au) return;
    if (this.fixerConfig !== this.parser.configVersion && this.parser.sps) {
      this.fixer.setSps(this.parser.sps);
      for (const pps of this.parser.pps) this.fixer.addPps(pps);
      this.fixerConfig = this.parser.configVersion;
    }
    if (this.needKeyframe) {
      if (!au.keyframe || au.pts < this.minStartPts - 900) return;
      this.needKeyframe = false;
    }
    if (au.keyframe && this.gop.length) this.finishGop();
    this.gop.push(au);
  }

  /** Makes the collected GOP decodable from its keyframe where possible (see h264-rap.ts). */
  private finishGop(): void {
    const gop = this.gop;
    this.gop = [];
    const key = gop[0];
    const leading = gop.map((au, i) => i > 0 && au.pts < key.pts);
    const r = this.fixer.processGop(
      gop.map((au) => au.nals),
      leading,
      this.continuous,
    );
    if (!r.frames) return; // not decodable without earlier frames: wait for the next GOP
    gop.forEach((au, i) => {
      const nals = r.frames![i];
      if (!nals) return;
      au.nals = nals;
      au.keyframe = i === 0 && r.sync;
      this.pending.push(au);
    });
    this.continuous = true;
  }

  /** Random access fix-up counters (diagnostics). */
  get fixStats() {
    return this.fixer.stats;
  }

  /** Emits all complete samples (the last AU is held back to know its duration unless `final`). */
  take(final = false): Output {
    const out: Output = {};
    if (final && this.gop.length) this.finishGop();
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
    out.keyframes = units.filter((u) => u.keyframe).map((u) => (u.pts - this.origin) / VIDEO_TIMESCALE);
    return out;
  }
}

/**
 * Minimum samples per FLAC frame. Blu-ray PES packets carry only 5 ms of audio; TV media
 * pipelines stall on hundreds of tiny frames per second, so consecutive packets are joined.
 */
const FLAC_FRAME_SAMPLES = 4096;

export class LpcmRemuxer {
  format?: LpcmFormat;
  private frames: { data: Uint8Array; samples: number; index: number }[] = [];
  /** PCM of contiguous packets not yet turned into a FLAC frame. */
  private pending: { parts: Uint8Array[]; samples: number; index: number; fmt: LpcmFormat } | null = null;
  private emittedFormat = '';
  private seq = 1;

  constructor(private origin: number) {}

  reset(): void {
    this.frames = [];
    this.pending = null;
  }

  push(pes: PesPacket): void {
    if (pes.pts === undefined) return;
    const fmt = parseLpcmHeader(pes.data);
    if (!fmt) return;
    const samples = lpcmSampleCount(pes.data, fmt);
    if (samples <= 0) return;
    const rel = pes.pts - this.origin;
    if (rel < 0) return;
    const index = Math.round((rel * fmt.sampleRate) / VIDEO_TIMESCALE);
    const pcm = pes.data.subarray(4, 4 + samples * fmt.storedChannels * (fmt.bitsPerSample / 8));
    const p = this.pending;
    const sameFormat = p && p.fmt.channels === fmt.channels && p.fmt.sampleRate === fmt.sampleRate && p.fmt.bitsPerSample === fmt.bitsPerSample;
    if (p && sameFormat && Math.abs(index - (p.index + p.samples)) <= 2) {
      p.parts.push(pcm);
      p.samples += samples;
    } else {
      this.emitPending();
      this.pending = { parts: [pcm], samples, index, fmt };
    }
    if (this.pending!.samples >= FLAC_FRAME_SAMPLES) this.emitPending();
  }

  private emitPending(): void {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    this.format = p.fmt;
    const pcm = p.parts.length === 1 ? p.parts[0] : concatBytes(p.parts);
    this.frames.push({ data: lpcmToFlacFrame(pcm, p.fmt, p.samples, p.index), samples: p.samples, index: p.index });
  }

  /** Emits complete frames; with `final`, also the partial one (end of file). */
  take(final = false): Output {
    if (final) this.emitPending();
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
