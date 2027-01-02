/**
 * Streaming engine: reads the .m2ts source in chunks, demuxes it, remuxes the selected video
 * and audio tracks into fMP4 for Media Source Extensions, and collects PGS subtitles.
 * Seeking uses a bitrate estimate refined by probing timestamps in the file.
 */

import type { ByteSource } from '../io/source';
import { TsDemuxer, type PesPacket, type TsTrack } from '../ts/demuxer';
import { AacRemuxer, LpcmRemuxer, VideoRemuxer, VIDEO_TIMESCALE, type Output } from '../remux/remuxer';
import { parseLpcmHeader, lpcmDescription } from '../codec/lpcm';
import { aacDescription, parseAdts } from '../codec/aac';
import { PgsTrack } from '../pgs/pgs';

export interface AudioTrackInfo {
  pid: number;
  index: number;
  codec: string;
  label: string;
  language?: string;
  supported: boolean;
}

export interface SubtitleTrackInfo {
  pid: number;
  index: number;
  label: string;
  language?: string;
}

export interface EngineEvents {
  onTracks?: () => void;
  onError?: (message: string, error?: unknown) => void;
  onLog?: (message: string) => void;
  onBuffering?: (buffering: boolean) => void;
}

const CHUNK = 4 << 20; // 4 MiB per range request
const PROBE = 512 << 10; // bytes read to find a timestamp while seeking
const AHEAD = 25; // seconds buffered ahead of the playhead
const BEHIND = 10; // seconds kept behind the playhead

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Serialises appends/removes on a SourceBuffer. */
class BufferQueue {
  constructor(public sb: SourceBuffer, private mime: string) {}
  private wait(): Promise<void> {
    if (!this.sb.updating) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const done = () => {
        this.sb.removeEventListener('updateend', done);
        this.sb.removeEventListener('error', fail);
        resolve();
      };
      const fail = () => {
        this.sb.removeEventListener('updateend', done);
        this.sb.removeEventListener('error', fail);
        reject(new Error('SourceBuffer error'));
      };
      this.sb.addEventListener('updateend', done);
      this.sb.addEventListener('error', fail);
    });
  }
  async append(data: Uint8Array): Promise<void> {
    await this.wait();
    this.sb.appendBuffer(data as BufferSource);
    await this.wait();
  }
  /** Switches the codec of a SourceBuffer (e.g. FLAC → AAC on another audio track). */
  async changeType(mime: string): Promise<void> {
    if (mime === this.mime) return;
    await this.wait();
    this.sb.changeType(mime);
    this.mime = mime;
  }
  async remove(start: number, end: number): Promise<void> {
    if (end <= start) return;
    await this.wait();
    this.sb.remove(start, end);
    await this.wait();
  }
}

export class Engine {
  audioTracks: AudioTrackInfo[] = [];
  subtitleTracks: SubtitleTrackInfo[] = [];
  subtitles = new Map<number, PgsTrack>();
  audioPid = -1;
  duration = 0;
  stats = { bytesRead: 0, requests: 0, lastChunkMs: 0, readPos: 0 };

  private size = 0;
  private origin = 0;
  private videoPid = -1;
  private tracks: TsTrack[] = [];
  private ms?: MediaSource;
  private video?: BufferQueue;
  private audio?: BufferQueue;
  private demuxer = new TsDemuxer();
  private vRemux!: VideoRemuxer;
  private aRemux!: LpcmRemuxer | AacRemuxer;
  private readPos = 0;
  private generation = 0;
  private abort?: AbortController;
  private running = false;
  private destroyed = false;
  private pendingVideo: Output[] = [];
  private pendingAudio: Output[] = [];
  private seekTarget: number | null = null;
  /** Presentation times (s) of keyframes appended to the video buffer, ascending. */
  private keyframes: number[] = [];

  constructor(private el: HTMLVideoElement, private source: ByteSource, private events: EngineEvents = {}) {}

  /** Logs every append/remove (diagnostics). */
  static trace = false;
  /** Video only (diagnostics). */
  static noAudio = false;

  private log(msg: string): void {
    this.events.onLog?.(msg);
  }

  async open(preferredAudioIndex = 0): Promise<void> {
    this.size = await this.source.size();
    const head = await this.readRaw(0, Math.min(this.size, CHUNK));
    const info = this.scan(head, 0);
    // Private-data streams count as audio only when they carry AAC (ADTS).
    this.tracks = info.tracks.flatMap((t) => {
      if (t.codec !== 'private') return [t];
      const first = info.firstByPid.get(t.pid);
      return first && parseAdts(first.data) ? [{ ...t, codec: 'aac' }] : [];
    });
    const video = this.tracks.find((t) => t.kind === 'video');
    if (!video) throw new Error('Nie znaleziono ścieżki wideo');
    if (video.codec !== 'h264') throw new Error(`Nieobsługiwany kodek wideo: ${video.codec}`);
    this.videoPid = video.pid;

    const firstVideo = info.firstByPid.get(video.pid);
    if (!firstVideo) throw new Error('Brak klatek wideo na początku pliku');
    let origin = firstVideo.dts ?? firstVideo.pts!;
    for (const t of this.tracks) {
      if (t.kind !== 'audio') continue;
      const p = info.firstByPid.get(t.pid);
      if (p?.pts !== undefined) origin = Math.min(origin, p.pts);
    }
    this.origin = origin;

    let audioIndex = 0;
    this.audioTracks = this.tracks
      .filter((t) => t.kind === 'audio')
      .map((t) => {
        const first = info.firstByPid.get(t.pid);
        const fmt = t.codec === 'lpcm' && first ? parseLpcmHeader(first.data) : null;
        const adts = t.codec === 'aac' && first ? parseAdts(first.data) : null;
        const index = ++audioIndex;
        const desc = fmt ? lpcmDescription(fmt) : adts ? aacDescription(adts) : t.codec.toUpperCase();
        return {
          pid: t.pid,
          index,
          codec: t.codec,
          language: t.language,
          label: `Audio ${index}${t.language ? ` (${t.language})` : ''} – ${desc}`,
          supported: t.codec === 'lpcm' || (t.codec === 'aac' && !!adts),
        };
      });
    let subIndex = 0;
    this.subtitleTracks = this.tracks
      .filter((t) => t.kind === 'subtitle' && t.codec === 'pgs')
      .map((t) => {
        const index = ++subIndex;
        return { pid: t.pid, index, language: t.language, label: `Napisy ${index}${t.language ? ` (${t.language})` : ''}` };
      });
    for (const s of this.subtitleTracks) this.subtitles.set(s.pid, new PgsTrack((pts) => (pts - this.origin) / VIDEO_TIMESCALE));

    const playable = this.audioTracks.filter((a) => a.supported);
    const chosen = playable[preferredAudioIndex] ?? playable[0];
    this.audioPid = Engine.noAudio ? -1 : chosen?.pid ?? -1;

    // Duration from the last video timestamp near the end of the file.
    const tailStart = Math.max(0, this.size - CHUNK);
    const tail = this.scan(await this.readRaw(tailStart, this.size), tailStart);
    const lastPts = tail.lastPtsByPid.get(video.pid);
    this.duration = lastPts !== undefined ? (lastPts - this.origin) / VIDEO_TIMESCALE : 0;
    this.log(`open: size=${this.size} duration=${this.duration.toFixed(1)}s tracks=${this.tracks.map((t) => `${t.codec}@0x${t.pid.toString(16)}`).join(',')}`);

    this.events.onTracks?.();
    await this.attach();
    this.demuxer.onPes = (p) => this.onPes(p);
    this.resetRemuxers();
    this.applyFilter();
    this.el.addEventListener('seeking', this.onSeeking);
    this.seekTarget = 0; // lets afterAppend() skip a tiny gap before the first frame
    this.start(0);
  }

  destroy(): void {
    this.destroyed = true;
    this.generation++;
    this.abort?.abort();
    this.el.removeEventListener('seeking', this.onSeeking);
    if (this.el.src.startsWith('blob:')) URL.revokeObjectURL(this.el.src);
    this.el.removeAttribute('src');
    this.el.load();
  }

  /**
   * Switches the audio track. Audio is re-read from the current position; already buffered video
   * is kept up to the next keyframe and continues seamlessly from there (re-appending video the
   * decoder is already consuming would break its reference state).
   */
  async setAudioTrack(pid: number): Promise<void> {
    if (pid === this.audioPid) return;
    const t = this.audioTracks.find((a) => a.pid === pid);
    if (!t?.supported) throw new Error('Ta ścieżka audio nie jest obsługiwana');
    const codecChanged = t.codec !== this.audioTracks.find((a) => a.pid === this.audioPid)?.codec;
    this.audioPid = pid;
    this.applyFilter();
    if (codecChanged) this.aRemux = this.newAudioRemuxer();
    const now = this.el.currentTime;
    this.generation++;
    this.abort?.abort();
    while (this.running) await sleep(10);
    const vEnd = this.video ? this.rangeEnd(this.video.sb.buffered, now) : now;
    const splice = this.keyframes.find((k) => k > now + 0.5 && k < vEnd - 0.1);
    if (this.audio) await this.audio.remove(0, Infinity);
    if (this.video && splice !== undefined) {
      await this.video.remove(splice - 0.001, Infinity);
      this.keyframes = this.keyframes.filter((k) => k < splice);
      this.log(`audio switch: keep video until ${splice.toFixed(2)}s`);
      this.restartAt(now, splice);
    } else {
      if (this.video) await this.video.remove(0, Infinity);
      this.keyframes = [];
      this.restartAt(now);
    }
  }

  /** End of the buffered range containing t (or t). */
  /** Buffered ranges per SourceBuffer, for diagnostics. */
  bufferInfo(): string {
    const fmt = (q?: BufferQueue) => {
      if (!q) return '-';
      const b = q.sb.buffered;
      return Array.from({ length: b.length }, (_, i) => `${b.start(i).toFixed(2)}-${b.end(i).toFixed(2)}`).join(',');
    };
    return `v=[${fmt(this.video)}] a=[${fmt(this.audio)}]`;
  }

  private rangeEnd(r: TimeRanges, t: number): number {
    for (let i = 0; i < r.length; i++) if (t >= r.start(i) - 0.1 && t <= r.end(i)) return r.end(i);
    return t;
  }

  // ---------------------------------------------------------------------------

  private async attach(): Promise<void> {
    const ms = new MediaSource();
    this.ms = ms;
    this.el.src = URL.createObjectURL(ms);
    await new Promise<void>((resolve) => ms.addEventListener('sourceopen', () => resolve(), { once: true }));
    if (this.duration > 0) ms.duration = this.duration;
  }

  private applyFilter(): void {
    const pids = new Set<number>([this.videoPid, ...this.subtitleTracks.map((s) => s.pid)]);
    if (this.audioPid >= 0) pids.add(this.audioPid);
    this.demuxer.pidFilter = pids;
  }

  private resetRemuxers(): void {
    this.vRemux = new VideoRemuxer(this.origin);
    this.aRemux = this.newAudioRemuxer();
  }

  private newAudioRemuxer(): LpcmRemuxer | AacRemuxer {
    const codec = this.audioTracks.find((a) => a.pid === this.audioPid)?.codec;
    return codec === 'aac' ? new AacRemuxer(this.origin) : new LpcmRemuxer(this.origin);
  }

  private onPes(p: PesPacket): void {
    if (p.pid === this.videoPid) this.vRemux.push(p);
    else if (p.pid === this.audioPid) this.aRemux.push(p);
    else this.subtitles.get(p.pid)?.push(p.data, p.pts);
  }

  /** Demuxes a buffer standalone (all PIDs) to learn tracks and first/last timestamps. */
  private scan(buf: Uint8Array, offset: number) {
    const d = new TsDemuxer();
    // PAT/PMT may be absent from a mid-file buffer: reuse the known track PIDs.
    if (this.tracks.length) d.pidFilter = new Set(this.tracks.map((t) => t.pid));
    const firstByPid = new Map<number, PesPacket>();
    const lastPtsByPid = new Map<number, number>();
    d.onPes = (p) => {
      if (!firstByPid.has(p.pid) && p.pts !== undefined) firstByPid.set(p.pid, { ...p, data: p.data.slice(0, 16) });
      if (p.pts !== undefined) lastPtsByPid.set(p.pid, Math.max(lastPtsByPid.get(p.pid) ?? -Infinity, p.pts));
    };
    d.reset(offset);
    d.push(buf);
    d.flush();
    return { tracks: d.tracks, firstByPid, lastPtsByPid };
  }

  private async readRaw(start: number, end: number, signal?: AbortSignal): Promise<Uint8Array> {
    const t0 = performance.now();
    const data = await this.source.read(start, end, signal);
    this.stats.requests++;
    this.stats.bytesRead += data.length;
    this.stats.lastChunkMs = Math.round(performance.now() - t0);
    return data;
  }

  /** Media time (s) of the first timestamp found at byte `pos`. */
  private async probeTime(pos: number, signal: AbortSignal): Promise<number | null> {
    const buf = await this.readRaw(pos, Math.min(this.size, pos + PROBE), signal);
    const d = new TsDemuxer();
    d.pidFilter = new Set([this.videoPid, this.audioPid]);
    let found: number | null = null;
    // Audio PES are tiny and frequent, video PES carry the authoritative clock: take either.
    d.onPes = (p) => {
      if (found === null && p.pts !== undefined && (p.pid === this.videoPid || p.pid === this.audioPid)) {
        found = (p.pts - this.origin) / VIDEO_TIMESCALE;
      }
    };
    d.reset(pos);
    d.push(buf);
    d.flush();
    return found;
  }

  /** Finds a byte position whose timestamps are slightly before `target` seconds. */
  private async locate(target: number, signal: AbortSignal): Promise<number> {
    if (target <= 1) return 0;
    const want = target - 1.5; // land before the GOP containing target
    let lo = 0;
    let loT = 0;
    let hi = this.size;
    let hiT = this.duration;
    let pos = Math.floor((want / Math.max(1, this.duration)) * this.size);
    for (let i = 0; i < 8; i++) {
      pos = Math.max(lo, Math.min(hi - PROBE, pos));
      const t = await this.probeTime(pos, signal);
      if (Engine.trace) this.log(`locate ${want.toFixed(2)}: probe ${pos} -> ${t?.toFixed(2)} [${lo}, ${hi}]`);
      if (t === null) break;
      // Anything a little before the target will do: playback starts at the next keyframe.
      if (t <= target - 0.3 && t > target - 4) return pos;
      if (t > want) {
        hi = pos;
        hiT = t;
      } else {
        lo = pos;
        loT = t;
      }
      // Interpolate between the bracketing probes.
      const frac = hiT > loT ? (want - loT) / (hiT - loT) : 0.5;
      const next = Math.floor(lo + frac * (hi - lo));
      if (Math.abs(next - pos) < 188 * 64) break;
      pos = next;
    }
    if (lo > 0 || hi >= this.size) return lo;
    // Every probe landed after the target: step back about 3 s of data from the closest one.
    const bytesPerSecond = this.size / Math.max(1, this.duration);
    return Math.max(0, Math.floor(hi - 3 * bytesPerSecond));
  }

  private onSeeking = (): void => {
    const t = this.el.currentTime;
    if (this.isBuffered(t)) return;
    this.keyframes = [];
    this.log(`seek to ${t.toFixed(2)}s (unbuffered)`);
    this.generation++;
    this.abort?.abort();
    this.restartAt(t);
  };

  private isBuffered(t: number): boolean {
    for (const q of [this.video, this.audio]) {
      if (!q) continue;
      const b = q.sb.buffered;
      let ok = false;
      for (let i = 0; i < b.length; i++) if (t >= b.start(i) - 0.1 && t < b.end(i) - 0.5) ok = true;
      if (!ok) return false;
    }
    return true;
  }

  /** Restarts reading near `t`; video output resumes at the keyframe at `videoFrom` (s) if given. */
  private restartAt(t: number, videoFrom?: number): void {
    this.seekTarget = t;
    this.events.onBuffering?.(true);
    const gen = this.generation;
    const run = async () => {
      while (this.running) await sleep(10);
      if (gen !== this.generation) return;
      this.abort = new AbortController();
      const pos = await this.locate(t, this.abort.signal);
      if (gen !== this.generation) return;
      this.log(`restart for ${t.toFixed(2)}s at byte ${pos}`);
      this.start(pos, videoFrom);
    };
    run().catch((e) => {
      if (gen === this.generation && !this.destroyed) this.events.onError?.('Błąd przewijania', e);
    });
  }

  private start(pos: number, videoFrom?: number): void {
    this.readPos = pos;
    this.demuxer.reset(pos);
    this.vRemux.reset(videoFrom === undefined ? -Infinity : this.origin + Math.round(videoFrom * VIDEO_TIMESCALE));
    this.aRemux.reset();
    for (const s of this.subtitles.values()) s.resetPartial();
    this.pendingAudio = [];
    this.pendingVideo = [];
    const gen = this.generation;
    this.abort = new AbortController();
    this.pump(gen, this.abort.signal).catch((e) => {
      if (gen !== this.generation || this.destroyed) return;
      this.events.onError?.('Błąd odtwarzania', e);
    });
  }

  private bufferedAhead(): number {
    const t = this.el.currentTime;
    let ahead = Infinity;
    for (const q of [this.video, this.audio]) {
      if (!q) continue;
      const b = q.sb.buffered;
      let end = t;
      for (let i = 0; i < b.length; i++) if (t >= b.start(i) - 0.5 && t <= b.end(i)) end = b.end(i);
      ahead = Math.min(ahead, end - t);
    }
    return ahead === Infinity ? 0 : ahead;
  }

  private async pump(gen: number, signal: AbortSignal): Promise<void> {
    this.running = true;
    try {
      // Read one chunk ahead while the previous one is being processed.
      let next: Promise<Uint8Array> | null = null;
      while (gen === this.generation) {
        if (this.readPos >= this.size) {
          await this.flushOutputs(true);
          if (this.ms?.readyState === 'open' && !this.video?.sb.updating && !this.audio?.sb.updating) {
            try {
              this.ms.endOfStream();
            } catch {
              /* already ended */
            }
          }
          return;
        }
        if (this.seekTarget === null && this.bufferedAhead() > AHEAD) {
          await this.evict();
          await sleep(500);
          continue;
        }
        await this.evict();
        if (gen !== this.generation) return;
        const start = this.readPos;
        const end = Math.min(this.size, start + CHUNK);
        const chunk = await (next ?? this.readRaw(start, end, signal));
        next = null;
        if (gen !== this.generation) return;
        this.readPos = end;
        this.stats.readPos = end;
        if (end < this.size && this.bufferedAhead() < AHEAD) {
          next = this.readRaw(end, Math.min(this.size, end + CHUNK), signal);
          next.catch(() => {}); // handled when awaited
        }
        const t0 = performance.now();
        this.demuxer.push(chunk);
        if (Engine.trace) this.log(`cpu push ${(performance.now() - t0).toFixed(0)}ms`);
        await this.flushOutputs(false);
        if (gen !== this.generation) return;
        this.afterAppend();
      }
    } finally {
      this.running = false;
    }
  }

  private async flushOutputs(final: boolean): Promise<void> {
    if (final) this.demuxer.flush();
    const t0 = performance.now();
    const v = this.vRemux.take(final);
    const a = this.aRemux.take(final);
    if (Engine.trace) this.log(`cpu take ${(performance.now() - t0).toFixed(0)}ms`);
    if (v.init || v.segment) this.pendingVideo.push(v);
    if (v.keyframes?.length) {
      const now = this.el.currentTime;
      this.keyframes = this.keyframes.filter((k) => k > now - 60 && !v.keyframes!.includes(k)).concat(v.keyframes).sort((a, b) => a - b);
    }
    if (a.init || a.segment) this.pendingAudio.push(a);
    await this.ensureBuffers();
    if (!this.video) return; // waiting for both init segments
    for (const [queue, list] of [[this.video, this.pendingVideo], [this.audio, this.pendingAudio]] as const) {
      if (!queue) continue;
      while (list.length) {
        const o = list.shift()!;
        if (o.init) {
          if (o.mime) await queue.changeType(o.mime);
          await this.appendWithRetry(queue, o.init);
        }
        if (o.segment) {
          const t0 = performance.now();
          await this.appendWithRetry(queue, o.segment);
          if (Engine.trace) {
            const kind = queue === this.video ? 'v' : 'a';
            this.log(`append ${kind} ${(o.segment.length / 1024).toFixed(0)}KB ${o.start?.toFixed(2)}-${o.end?.toFixed(2)} ${(performance.now() - t0).toFixed(0)}ms @${this.el.currentTime.toFixed(2)}`);
          }
        }
      }
    }
  }

  /** Creates SourceBuffers once the first video (and audio, if any) init segments exist. */
  private async ensureBuffers(): Promise<void> {
    if (this.video || !this.ms) return;
    const vInit = this.pendingVideo.find((o) => o.init);
    const aInit = this.pendingAudio.find((o) => o.init);
    if (!vInit) return;
    if (this.audioPid >= 0 && !aInit) return;
    const vMime = vInit.mime!;
    if (!MediaSource.isTypeSupported(vMime)) throw new Error(`Przeglądarka nie obsługuje ${vMime}`);
    this.video = new BufferQueue(this.ms.addSourceBuffer(vMime), vMime);
    if (aInit) {
      if (!MediaSource.isTypeSupported(aInit.mime!)) throw new Error(`Przeglądarka nie obsługuje ${aInit.mime}`);
      this.audio = new BufferQueue(this.ms.addSourceBuffer(aInit.mime!), aInit.mime!);
    }
    this.log(`buffers: ${vMime} + ${aInit?.mime ?? 'no audio'}`);
  }

  private async appendWithRetry(q: BufferQueue, data: Uint8Array): Promise<void> {
    for (let i = 0; ; i++) {
      try {
        await q.append(data);
        return;
      } catch (e) {
        if (!(e instanceof DOMException && e.name === 'QuotaExceededError') || i > 10) throw e;
        this.log('quota exceeded, evicting');
        await this.evict(true);
        await sleep(1000);
      }
    }
  }

  private async evict(aggressive = false): Promise<void> {
    const t = this.el.currentTime;
    const keep = aggressive ? 2 : BEHIND;
    // Slack avoids a tiny remove() on every pump iteration.
    const slack = aggressive ? 0 : 5;
    for (const q of [this.video, this.audio]) {
      if (!q) continue;
      const b = q.sb.buffered;
      if (b.length && b.start(0) < t - keep - slack) {
        if (Engine.trace) this.log(`remove ${q === this.video ? 'v' : 'a'} 0-${(t - keep).toFixed(2)} @${t.toFixed(2)}`);
        await q.remove(0, t - keep);
      }
      // Drop data far ahead that belongs to an older position (after backward seeks): browsers
      // only garbage-collect behind the playhead, so it would starve the new position.
      if (b.length && b.end(b.length - 1) > t + AHEAD * 2 + slack) {
        if (Engine.trace) this.log(`remove ${q === this.video ? 'v' : 'a'} ${(t + AHEAD * 2).toFixed(2)}-end @${t.toFixed(2)}`);
        await q.remove(t + AHEAD * 2, Infinity);
      }
    }
  }


  /** After a seek, nudges the playhead into buffered data if the first keyframe landed just after it. */
  private afterAppend(): void {
    if (this.seekTarget === null || !this.video) return;
    const t = this.seekTarget;
    const b = this.video.sb.buffered;
    for (let i = 0; i < b.length; i++) {
      if (t >= b.start(i) && t < b.end(i)) {
        this.seekTarget = null;
        this.events.onBuffering?.(false);
        return;
      }
      if (b.start(i) > t && b.start(i) - t < 3) {
        this.log(`nudging playhead ${t.toFixed(2)} -> ${b.start(i).toFixed(2)}`);
        this.seekTarget = null;
        this.el.currentTime = b.start(i) + 0.01;
        this.events.onBuffering?.(false);
        return;
      }
    }
  }

  /** Seconds → media position helpers for the UI. */
  get bufferedEnd(): number {
    return this.el.currentTime + this.bufferedAhead();
  }
}
