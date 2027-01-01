import { HttpSource } from './io/source';
import { PlayerView } from './ui/player-view';
import { HomeView } from './ui/home-view';
import { installRemoteLog } from './debug/remote-log';
import { driveSource, type DriveFile } from './drive/api';
import { auth } from './drive/auth';
import { runProbe } from './debug/probe';
import { installBackTrap } from './ui/back-trap';
import { installFocusGate } from './ui/focus-gate';
import { Engine } from './player/engine';
import { SubtitleRenderer } from './ui/subtitles';
import { installRemoteCommands } from './debug/remote-cmd';

const app = document.getElementById('app')!;
const params = new URLSearchParams(location.search);
const log = installRemoteLog(import.meta.env.DEV || params.has('debug'));

/** Token lifetime needed before starting an episode (covers a full episode without refresh). */
const EPISODE_TOKEN_SECONDS = 50 * 60;

let current: { destroy(): void } | null = null;

function show<T extends { destroy(): void }>(view: T): T {
  current?.destroy();
  current = view;
  return view;
}

function home(): void {
  show(new HomeView(app, { play: (f, list) => void playDrive(f, list) }));
}

async function playDrive(file: DriveFile, playlist: DriveFile[]): Promise<void> {
  try {
    // Called from a key/click handler, so Google's popup is allowed if a refresh is needed.
    await auth.ensure(EPISODE_TOKEN_SECONDS);
  } catch (e) {
    alert(`Logowanie nieudane: ${e instanceof Error ? e.message : e}`);
    return;
  }
  const index = playlist.findIndex((f) => f.id === file.id);
  const next = index >= 0 ? playlist[index + 1] : undefined;
  const view = show(
    new PlayerView(app, driveSource(file), {
      title: file.name,
      key: `drive:${file.id}`,
      log,
      onExit: home,
      next: next ? { title: next.name, play: () => void playDrive(next, playlist) } : undefined,
    }),
  );
  (window as unknown as { __player: PlayerView }).__player = view;
  void view.start();
}

/** Dev/testing entry: ?src=<url of an .m2ts served with Range support>. */
function playUrl(src: string): void {
  const name = decodeURIComponent(src.split('/').pop() ?? src);
  const view = show(new PlayerView(app, new HttpSource(src, name), { title: name, key: `url:${src}`, log }));
  (window as unknown as { __player: PlayerView }).__player = view;
  void view.start();
}

// Periodic playback status in the remote log (dev builds or ?debug), for watching a TV from the PC.
if (import.meta.env.DEV || params.has('debug')) {
  Engine.trace = params.has('trace');
  Engine.noAudio = params.has('noaudio');
  if (Engine.trace) SubtitleRenderer.onDraw = log;
  document.addEventListener('keydown', (e) => log(`key ${e.keyCode} ${e.key}`), true);
  window.addEventListener('focus', () => log('window focus'));
  window.addEventListener('blur', () => log('window blur'));
  document.addEventListener('click', (e) => log(`click ${e.clientX},${e.clientY} ${(e.target as Element).tagName}.${(e.target as Element).className}`), true);
  let last = performance.now();
  let maxGap = 0;
  let frames = 0;
  const tick = () => {
    const now = performance.now();
    maxGap = Math.max(maxGap, now - last);
    last = now;
    frames++;
    requestAnimationFrame(tick);
  };
  requestAnimationFrame(tick);
  let timerTicks = 0;
  let timerLast = performance.now();
  let timerGap = 0;
  setInterval(() => {
    const now = performance.now();
    timerGap = Math.max(timerGap, now - timerLast);
    timerLast = now;
    timerTicks++;
  }, 100);
  let hooked: HTMLVideoElement | null = null;
  setInterval(() => {
    const v = document.querySelector('video');
    if (!v) return;
    if (hooked !== v) {
      hooked = v;
      for (const ev of ['waiting', 'playing', 'stalled', 'seeking', 'seeked', 'error'])
        v.addEventListener(ev, () => log(`event ${ev} t=${v.currentTime.toFixed(2)} wall=${(performance.now() / 1000).toFixed(2)}`));
    }
    const q = v.getVideoPlaybackQuality?.();
    const player = (window as unknown as { __player?: PlayerView }).__player;
    const p = player as unknown as { subtitlePid?: number; engine?: Engine } | undefined;
    // Share of the subtitle overlay that is painted (downscaled), to see subtitles without a screenshot.
    let painted = 0;
    const overlay = document.querySelector<HTMLCanvasElement>('.player canvas');
    if (overlay && overlay.width) {
      const small = document.createElement('canvas');
      small.width = 96;
      small.height = 54;
      const ctx = small.getContext('2d')!;
      ctx.drawImage(overlay, 0, 0, 96, 54);
      const px = ctx.getImageData(0, 0, 96, 54).data;
      for (let i = 3; i < px.length; i += 4) if (px[i] > 0) painted++;
    }
    const tracks = p?.engine ? `audio=0x${p.engine.audioPid.toString(16)} subs=${(p.subtitlePid ?? -1) >= 0 ? '0x' + p.subtitlePid!.toString(16) : '-'} subPx=${painted} ` : '';
    log(
      `status focus=${document.hasFocus()}/${document.activeElement?.tagName ?? '-'} ${tracks}t=${v.currentTime.toFixed(1)} paused=${v.paused} ready=${v.readyState} ${player?.engine?.bufferInfo() ?? ''} ` +
        `dropped=${q?.droppedVideoFrames ?? '?'}/${q?.totalVideoFrames ?? '?'} raf=${frames}/10s maxGap=${maxGap.toFixed(0)}ms timer=${timerTicks}/10s maxGap=${timerGap.toFixed(0)}ms` +
        (v.error ? ` error=${v.error.code} ${v.error.message}` : ''),
    );
    frames = 0;
    maxGap = 0;
    timerTicks = 0;
    timerGap = 0;
  }, 10_000);
}

if (import.meta.env.DEV) installRemoteCommands(log);
installBackTrap();
if (!params.has('probe')) installFocusGate(log);

const src = params.get('src');
if (params.has('probe')) void runProbe(app, log);
else if (src) playUrl(src);
else home();
