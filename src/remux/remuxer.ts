/**
 * Turns demuxed PES packets into fragmented-MP4 segments for MSE:
 * one video SourceBuffer (H.264 passthrough) and one audio SourceBuffer (LPCM → FLAC, or AAC).
 */

import { H264Parser, avcCodecString, buildAvcC, toLengthPrefixed, type AccessUnit } from '../codec/h264';
import { RandomAccessFixer } from '../codec/h264-rap';
import { parseLpcmHeader, lpcmSampleCount, type LpcmFormat } from '../codec/lpcm';
import { lpcmToFlacFrame, streamInfo } from '../codec/flac';
import { initSegment, mediaSegment, type Sample } from '../mp4/fmp4';
import { aacCodecString, audioSpecificConfig, isAdtsSync, parseAdts, type AdtsFrame } from '../codec/aac';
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

interface AudioFrame {
  data: Uint8Array;
  samples: number;
  /** Start, in samples on the media timeline. */
  index: number;
}

/** Shared part of the audio remuxers: turns timed frames into fMP4 segments (one SourceBuffer). */
abstract class AudioRemuxer {
  protected frames: AudioFrame[] = [];
  private emittedConfig = '';
  private seq = 1;

  constructor(protected origin: number) {}

  abstract push(pes: PesPacket): void;

  reset(): void {
    this.frames = [];
  }

  /** Emits frames held back for aggregation (end of file). */
  protected flushPending(): void {}

  /** Current stream configuration: a key that changes with it, the init segment and MIME type. */
  protected abstract config(): { key: string; sampleRate: number; init: () => Uint8Array; mime: string } | null;

  /** Emits complete frames; with `final`, also any partial one (end of file). */
  take(final = false): Output {
    if (final) this.flushPending();
    const out: Output = {};
    const cfg = this.config();
    if (!cfg || this.frames.length === 0) return out;
    if (cfg.key !== this.emittedConfig) {
      out.init = cfg.init();
      out.mime = cfg.mime;
      this.emittedConfig = cfg.key;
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
    out.start = frames[0].index / cfg.sampleRate;
    out.end = (last.index + last.samples) / cfg.sampleRate;
    return out;
  }
}

/**
 * Minimum samples per FLAC frame. Blu-ray PES packets carry only 5 ms of audio; TV media
 * pipelines stall on hundreds of tiny frames per second, so consecutive packets are joined.
 */
const FLAC_FRAME_SAMPLES = 4096;

/** Blu-ray LPCM → verbatim FLAC frames. */
export class LpcmRemuxer extends AudioRemuxer {
  format?: LpcmFormat;
  /** PCM of contiguous packets not yet turned into a FLAC frame. */
  private pending: { parts: Uint8Array[]; samples: number; index: number; fmt: LpcmFormat } | null = null;

  override reset(): void {
    super.reset();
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
      this.flushPending();
      this.pending = { parts: [pcm], samples, index, fmt };
    }
    if (this.pending!.samples >= FLAC_FRAME_SAMPLES) this.flushPending();
  }

  protected override flushPending(): void {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    this.format = p.fmt;
    const pcm = p.parts.length === 1 ? p.parts[0] : concatBytes(p.parts);
    this.frames.push({ data: lpcmToFlacFrame(pcm, p.fmt, p.samples, p.index), samples: p.samples, index: p.index });
  }

  protected config() {
    const fmt = this.format;
    if (!fmt) return null;
    return {
      key: `${fmt.channels}/${fmt.sampleRate}/${fmt.bitsPerSample}`,
      sampleRate: fmt.sampleRate,
      mime: 'audio/mp4; codecs="flac"',
      init: () =>
        initSegment({
          kind: 'audio',
          timescale: fmt.sampleRate,
          channels: fmt.channels,
          sampleRate: fmt.sampleRate,
          bitsPerSample: fmt.bitsPerSample,
          flacStreamInfo: streamInfo(fmt),
        }),
    };
  }
}

/** AAC in ADTS → raw AAC frames (the ADTS headers become the `esds` config). */
export class AacRemuxer extends AudioRemuxer {
  format?: AdtsFrame;
  /** Bytes of a frame that continues in the next PES. */
  private carry: Uint8Array | null = null;
  /** Timeline position (samples) of the next frame when no timestamp applies to it. */
  private nextIndex: number | null = null;

  override reset(): void {
    super.reset();
    this.carry = null;
    this.nextIndex = null;
  }

  push(pes: PesPacket): void {
    const carried = this.carry?.length ?? 0;
    const buf = carried ? concatBytes([this.carry!, pes.data]) : pes.data;
    this.carry = null;
    let o = 0;
    let timed = false;
    while (o < buf.length) {
      const h = parseAdts(buf, o);
      if (!h) {
        if (buf.length - o < 7 && isAdtsSync(buf, o)) break; // header split across PES packets
        o++; // resync
        continue;
      }
      if (o + h.frameLength > buf.length) break;
      // The PES timestamp belongs to the first frame that starts in this packet.
      if (!timed && o >= carried && pes.pts !== undefined) {
        timed = true;
        const rel = pes.pts - this.origin;
        const index = Math.round((rel * h.sampleRate) / VIDEO_TIMESCALE);
        if (this.nextIndex === null || Math.abs(index - this.nextIndex) > 2) this.nextIndex = index;
      }
      if (this.nextIndex !== null) {
        this.format = h;
        this.frames.push({ data: buf.slice(o + h.headerLength, o + h.frameLength), samples: h.samples, index: this.nextIndex });
        this.nextIndex += h.samples;
      }
      o += h.frameLength;
    }
    if (o < buf.length) this.carry = buf.slice(o);
    // Frames before the origin (audio starting ahead of video) cannot be placed on the timeline.
    while (this.frames.length && this.frames[0].index < 0) this.frames.shift();
  }

  protected config() {
    const f = this.format;
    if (!f) return null;
    return {
      key: `${f.objectType}/${f.sampleRate}/${f.channelConfig}`,
      sampleRate: f.sampleRate,
      mime: `audio/mp4; codecs="${aacCodecString(f)}"`,
      init: () =>
        initSegment({
          kind: 'audio',
          timescale: f.sampleRate,
          channels: f.channelConfig || 2,
          sampleRate: f.sampleRate,
          aacConfig: audioSpecificConfig(f),
        }),
    };
  }
}
