/**
 * Capability probe (?probe): reports what this browser's MSE accepts, on screen and to the
 * remote log. Used to learn what a TV's media pipeline can do before relying on it.
 */

import { initSegment, mediaSegment } from '../mp4/fmp4';
import { lpcmToFlacFrame, streamInfo } from '../codec/flac';
import type { LpcmFormat } from '../codec/lpcm';

const TYPES = [
  'video/mp4; codecs="avc1.640029"',
  'video/mp4; codecs="avc1.640033"',
  'audio/mp4; codecs="flac"',
  'audio/mp4; codecs="fLaC"',
  'audio/mp4; codecs="opus"',
  'audio/webm; codecs="opus"',
  'audio/mp4; codecs="mp4a.40.2"',
  'audio/mp4; codecs="ac-3"',
  'audio/mp4; codecs="ec-3"',
  'video/mp2t; codecs="avc1.640029,mp4a.40.2"',
];

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** One second of a 440 Hz tone as FLAC-in-fMP4, built exactly like the real audio path. */
function flacTestMedia(): Uint8Array[] {
  const fmt: LpcmFormat = { channels: 2, storedChannels: 2, sampleRate: 48000, bitsPerSample: 16 };
  const init = initSegment({ kind: 'audio', timescale: 48000, channels: 2, sampleRate: 48000, bitsPerSample: 16, flacStreamInfo: streamInfo(fmt) });
  const frames = [];
  const per = 240;
  for (let f = 0; f < 200; f++) {
    const pcm = new Uint8Array(per * 4);
    const view = new DataView(pcm.buffer);
    for (let i = 0; i < per; i++) {
      const v = Math.round(Math.sin((2 * Math.PI * 440 * (f * per + i)) / 48000) * 8000);
      view.setInt16(i * 4, v); // Blu-ray LPCM is big-endian
      view.setInt16(i * 4 + 2, v);
    }
    frames.push({ data: lpcmToFlacFrame(pcm, fmt, per, f * per), duration: per, keyframe: true });
  }
  return [init, mediaSegment(1, 0, frames, false)];
}

async function appendTest(mime: string, parts: Uint8Array[]): Promise<string> {
  if (!('MediaSource' in window)) return 'brak MediaSource';
  const audio = document.createElement('audio');
  audio.muted = true;
  const ms = new MediaSource();
  audio.src = URL.createObjectURL(ms);
  await new Promise((r) => ms.addEventListener('sourceopen', r, { once: true }));
  try {
    const sb = ms.addSourceBuffer(mime);
    for (const p of parts) {
      const done = new Promise<void>((ok, fail) => {
        sb.addEventListener('updateend', () => ok(), { once: true });
        sb.addEventListener('error', () => fail(new Error('SourceBuffer error')), { once: true });
      });
      sb.appendBuffer(p as BufferSource);
      await done;
    }
    const b = sb.buffered;
    const range = b.length ? `${b.start(0).toFixed(2)}-${b.end(b.length - 1).toFixed(2)}s` : 'pusty';
    ms.endOfStream();
    await audio.play().catch(() => {});
    await sleep(1500);
    return `buffered ${range}, czas po 1.5 s: ${audio.currentTime.toFixed(2)}${audio.error ? `, błąd ${audio.error.code}` : ''}`;
  } catch (e) {
    return `błąd: ${e instanceof Error ? e.message : e}`;
  } finally {
    audio.removeAttribute('src');
    audio.load();
  }
}

export async function runProbe(host: HTMLElement, log: (msg: string) => void): Promise<void> {
  host.innerHTML = '<div class="probe"><h1>Diagnostyka</h1><pre></pre></div>';
  const pre = host.querySelector('pre')!;
  const out = (line: string) => {
    pre.textContent += line + '\n';
    log(`probe: ${line}`);
  };
  out(`UA: ${navigator.userAgent}`);
  out(`ekran: ${screen.width}x${screen.height}, okno ${innerWidth}x${innerHeight}, dpr ${devicePixelRatio}`);
  const MS = (window as unknown as { MediaSource?: typeof MediaSource }).MediaSource;
  out(`MediaSource: ${!!MS}, changeType: ${!!MS && 'changeType' in SourceBuffer.prototype}`);
  for (const t of TYPES) out(`${MS?.isTypeSupported(t) ? 'TAK' : 'nie'}  ${t}`);
  const v = document.createElement('video');
  out(`canPlayType video/mp2t: "${v.canPlayType('video/mp2t')}", video/MP2T: "${v.canPlayType('video/MP2T')}"`);
  out(`AudioContext: ${'AudioContext' in window || 'webkitAudioContext' in window}, WebCodecs: ${'AudioEncoder' in window}/${'VideoDecoder' in window}`);
  out(`FLAC append: ${await appendTest('audio/mp4; codecs="flac"', flacTestMedia())}`);
  out('koniec');
}
