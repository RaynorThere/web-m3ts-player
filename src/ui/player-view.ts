/**
 * Player screen: video + PGS overlay, on-screen controls and track menus, driven by a TV remote
 * (arrows/OK/Back/media keys) or mouse/pointer.
 */

import { Engine } from '../player/engine';
import type { ByteSource } from '../io/source';
import { SubtitleRenderer } from './subtitles';
import { keyAction, type Action } from './keys';
import { formatTime } from './format';
import { prefs, savePosition, loadPosition } from './storage';

interface MenuItem {
  label: string;
  selected: boolean;
  disabled?: boolean;
  run: () => void;
}

const SEEK_STEP = 10;
const SEEK_BIG = 60;
const OSD_TIMEOUT = 5000;

export interface PlayerViewOptions {
  title: string;
  /** Stable key for remembering the position (e.g. Drive file id). */
  key: string;
  onExit?: () => void;
  /** Next episode, offered when this one ends. */
  next?: { title: string; play: () => void };
  log?: (msg: string) => void;
  /** Quality variants of this episode, best first (see library/variants.ts). */
  qualities?: { label: string; size?: number }[];
  /** Index of the variant being played. */
  quality?: number;
  /** Switch to another variant, continuing at `t` seconds. */
  onQuality?: (index: number, t: number) => void;
  /** Start here instead of the remembered position (after a quality switch). */
  startAt?: number;
}

/** Buffer underruns within this window that suggest a lower quality. */
const STALL_WINDOW = 120_000;
const STALLS_FOR_HINT = 2;

export class PlayerView {
  readonly root: HTMLElement;
  private video: HTMLVideoElement;
  readonly engine: Engine;
  private subs: SubtitleRenderer;
  private subtitlePid = -1;
  private osd: HTMLElement;
  private menu: HTMLElement;
  private spinner: HTMLElement;
  private toastEl: HTMLElement;
  private debugEl: HTMLElement;
  private els: Record<string, HTMLElement> = {};
  private controls: HTMLElement[] = [];
  private focus = 0; // index in controls; -1 = progress bar
  private menuItems: MenuItem[] = [];
  private menuIndex = 0;
  private osdTimer = 0;
  private pendingSeek: number | null = null;
  private seekTimer = 0;
  private uiTimer = 0;
  private toastTimer = 0;
  private lastSave = 0;
  private nextTimer = 0;
  private lastSeekAt = 0;
  private everPlayed = false;
  private stalls: number[] = [];
  private hinted = false;

  constructor(host: HTMLElement, source: ByteSource, private opts: PlayerViewOptions) {
    this.root = document.createElement('div');
    this.root.className = 'player';
    this.root.innerHTML = `
      <div class="stage"><video playsinline></video><canvas class="subs"></canvas></div>
      <div class="spinner hidden"></div>
      <div class="osd">
        <div class="osd-title"></div>
        <div class="progress" data-c="progress"><div class="buffered"></div><div class="played"></div><div class="seek-label hidden"></div></div>
        <div class="row">
          <button data-act="play" class="ctl">▶</button>
          <span class="time">0:00 / 0:00</span>
          <span class="spacer"></span>
          <button data-act="audio" class="ctl">Audio</button>
          <button data-act="subs" class="ctl">Napisy</button>
          <button data-act="quality" class="ctl">Jakość</button>
          <button data-act="exit" class="ctl">Lista</button>
        </div>
      </div>
      <div class="menu hidden"><h2></h2><ul></ul></div>
      <div class="toast hidden"></div>
      <pre class="debug hidden"></pre>`;
    host.appendChild(this.root);
    const q = <T extends HTMLElement>(sel: string) => this.root.querySelector(sel) as T;
    this.video = q<HTMLVideoElement>('video');
    this.osd = q('.osd');
    this.menu = q('.menu');
    this.spinner = q('.spinner');
    this.toastEl = q('.toast');
    this.debugEl = q('.debug');
    for (const name of ['buffered', 'played', 'seek-label', 'time', 'osd-title', 'progress']) this.els[name] = q(`.${name}`);
    this.els['osd-title'].textContent = opts.title;
    this.controls = Array.from(this.root.querySelectorAll<HTMLElement>('.ctl'));
    const hide = (act: string, hidden: boolean) => {
      if (hidden) this.controls = this.controls.filter((c) => c.dataset.act !== act);
      this.root.querySelector(`[data-act="${act}"]`)?.classList.toggle('hidden', hidden);
    };
    hide('exit', !opts.onExit);
    hide('quality', !this.hasQualities);

    this.subs = new SubtitleRenderer(this.video, q<HTMLCanvasElement>('canvas'));
    this.engine = new Engine(this.video, source, {
      onTracks: () => this.onTracks(),
      onError: (m, e) => this.fail(m, e),
      onLog: (m) => this.opts.log?.(m),
      onBuffering: (b) => this.spinner.classList.toggle('hidden', !b),
    });

    this.bindPointer();
    document.addEventListener('keydown', this.onKey);
    this.video.addEventListener('waiting', () => {
      this.spinner.classList.remove('hidden');
      this.onStall();
    });
    this.video.addEventListener('seeking', () => (this.lastSeekAt = performance.now()));
    this.video.addEventListener('playing', () => {
      this.everPlayed = true;
      this.spinner.classList.add('hidden');
    });
    this.video.addEventListener('canplay', () => this.spinner.classList.add('hidden'));
    this.video.addEventListener('play', () => this.updatePlayButton());
    this.video.addEventListener('pause', () => this.updatePlayButton());
    this.video.addEventListener('ended', () => this.onEnded());
    this.video.addEventListener('error', () => this.fail(`Błąd dekodera (${this.video.error?.code}: ${this.video.error?.message ?? ''})`));
    this.uiTimer = window.setInterval(() => this.tick(), 250);
    this.spinner.classList.remove('hidden');
    this.showOsd();
  }

  async start(): Promise<void> {
    try {
      await this.engine.open(prefs.audioIndex);
    } catch (e) {
      this.fail('Nie udało się otworzyć pliku', e);
      return;
    }
    const { startAt, qualities, quality } = this.opts;
    if (startAt !== undefined) {
      if (startAt > 1) this.video.currentTime = Math.min(startAt, this.engine.duration - 1);
      if (qualities && quality !== undefined) this.toast(`Jakość: ${qualities[quality].label}`);
    } else {
      const resume = loadPosition(this.opts.key);
      if (resume > 30 && resume < this.engine.duration - 60) {
        this.video.currentTime = resume;
        this.toast(`Wznowiono od ${formatTime(resume)}`);
      }
    }
    this.video.play().catch(() => this.showOsd(true));
  }

  destroy(): void {
    clearInterval(this.nextTimer);
    savePosition(this.opts.key, this.video.currentTime, this.engine.duration);
    document.removeEventListener('keydown', this.onKey);
    clearInterval(this.uiTimer);
    this.subs.destroy();
    this.engine.destroy();
    this.root.remove();
  }

  /** Counts down to the next episode; OK starts it now, Back cancels. */
  private onEnded(): void {
    savePosition(this.opts.key, this.engine.duration, this.engine.duration);
    const next = this.opts.next;
    if (!next) {
      this.showOsd(true);
      return;
    }
    let left = 10;
    const render = () => {
      this.toastEl.textContent = `Następny: ${next.title} za ${left} s  (OK – teraz, Wstecz – anuluj)`;
      this.toastEl.classList.remove('hidden');
    };
    render();
    clearTimeout(this.toastTimer);
    this.nextTimer = window.setInterval(() => {
      if (--left <= 0) {
        clearInterval(this.nextTimer);
        next.play();
      } else render();
    }, 1000);
  }

  private get countingDown(): boolean {
    return !!this.nextTimer && this.video.ended;
  }

  // --- tracks ---------------------------------------------------------------

  private onTracks(): void {
    const subs = this.engine.subtitleTracks;
    const want = prefs.subtitleIndex;
    const sub = want > 0 ? subs.find((s) => s.index === want) : undefined;
    this.setSubtitle(sub?.pid ?? -1, false);
  }

  private setSubtitle(pid: number, remember = true): void {
    this.subtitlePid = pid;
    this.subs.setTrack(pid >= 0 ? this.engine.subtitles.get(pid) ?? null : null);
    if (remember) prefs.subtitleIndex = this.engine.subtitleTracks.find((s) => s.pid === pid)?.index ?? 0;
  }

  private async setAudio(pid: number): Promise<void> {
    const t = this.engine.audioTracks.find((a) => a.pid === pid);
    if (!t) return;
    try {
      await this.engine.setAudioTrack(pid);
      prefs.audioIndex = this.engine.audioTracks.filter((a) => a.supported).indexOf(t);
      this.toast(t.label);
    } catch (e) {
      this.fail('Nie można zmienić ścieżki audio', e);
    }
  }

  private get hasQualities(): boolean {
    return (this.opts.qualities?.length ?? 0) > 1 && !!this.opts.onQuality;
  }

  /** Suggests a lower quality when playback keeps running out of data. */
  private onStall(): void {
    const now = performance.now();
    if (!this.everPlayed || this.video.seeking || now - this.lastSeekAt < 5000) return;
    this.stalls = this.stalls.filter((t) => now - t < STALL_WINDOW).concat(now);
    this.opts.log?.(`stall #${this.stalls.length} at ${this.video.currentTime.toFixed(1)}s`);
    const q = this.opts.quality ?? 0;
    if (this.hinted || this.stalls.length < STALLS_FOR_HINT || !this.hasQualities || q >= this.opts.qualities!.length - 1) return;
    this.hinted = true;
    this.toast('Łącze nie nadąża – wybierz niższą jakość (czerwony przycisk lub „Jakość”)', 8000);
  }

  private qualityDetail(size?: number): string {
    if (!size) return '';
    const d = this.engine.duration;
    const rate = d > 0 ? `, ~${((size * 8) / d / 1e6).toFixed(1)} Mb/s` : '';
    return ` – ${(size / 1e9).toFixed(2)} GB${rate}`;
  }

  private openMenu(kind: 'audio' | 'subs' | 'quality'): void {
    const h2 = this.menu.querySelector('h2')!;
    if (kind === 'quality') {
      if (!this.hasQualities) return;
      h2.textContent = 'Jakość';
      const current = this.opts.quality ?? 0;
      this.menuItems = this.opts.qualities!.map((q, i) => ({
        label: `${q.label}${this.qualityDetail(q.size)}`,
        selected: i === current,
        run: () => {
          if (i !== current) this.opts.onQuality!(i, this.pendingSeek ?? this.video.currentTime);
        },
      }));
    } else if (kind === 'audio') {
      h2.textContent = 'Ścieżka dźwiękowa';
      this.menuItems = this.engine.audioTracks.map((a) => ({
        label: a.supported ? a.label : `${a.label} (nieobsługiwana)`,
        selected: a.pid === this.engine.audioPid,
        disabled: !a.supported,
        run: () => void this.setAudio(a.pid),
      }));
    } else {
      h2.textContent = 'Napisy';
      this.menuItems = [
        { label: 'Wyłączone', selected: this.subtitlePid < 0, run: () => this.setSubtitle(-1) },
        ...this.engine.subtitleTracks.map((s) => ({ label: s.label, selected: s.pid === this.subtitlePid, run: () => this.setSubtitle(s.pid) })),
      ];
    }
    this.menuIndex = Math.max(0, this.menuItems.findIndex((m) => m.selected));
    this.renderMenu();
    this.menu.classList.remove('hidden');
    this.showOsd(true);
  }

  private renderMenu(): void {
    const ul = this.menu.querySelector('ul')!;
    ul.innerHTML = '';
    this.menuItems.forEach((item, i) => {
      const li = document.createElement('li');
      li.textContent = `${item.selected ? '● ' : ''}${item.label}`;
      li.classList.toggle('focused', i === this.menuIndex);
      li.classList.toggle('disabled', !!item.disabled);
      li.addEventListener('click', () => this.chooseMenu(i));
      ul.appendChild(li);
    });
  }

  private chooseMenu(i: number): void {
    const item = this.menuItems[i];
    if (!item || item.disabled) return;
    this.closeMenu();
    item.run();
  }

  private closeMenu(): void {
    this.menu.classList.add('hidden');
    this.menuItems = [];
  }

  private get menuOpen(): boolean {
    return this.menuItems.length > 0;
  }

  // --- input -----------------------------------------------------------------

  private onKey = (e: KeyboardEvent): void => {
    if (e.key === 'd' || e.keyCode === 406) {
      this.debugEl.classList.toggle('hidden');
      e.preventDefault();
      return;
    }
    const a = keyAction(e);
    if (!a) return;
    e.preventDefault();
    if (this.countingDown && (a === 'ok' || a === 'back')) {
      clearInterval(this.nextTimer);
      this.nextTimer = 0;
      this.toastEl.classList.add('hidden');
      if (a === 'ok') this.opts.next?.play();
      return;
    }
    this.handle(a);
  };

  private handle(a: Action): void {
    const osdVisible = !this.osd.classList.contains('hidden');
    switch (a) {
      case 'play':
        void this.video.play();
        this.showOsd();
        return;
      case 'pause':
        this.video.pause();
        this.showOsd(true);
        return;
      case 'playpause':
        this.togglePlay();
        return;
      case 'stop':
        this.video.pause();
        this.exit();
        return;
      case 'ff':
        this.seekBy(SEEK_BIG);
        return;
      case 'rw':
        this.seekBy(-SEEK_BIG);
        return;
      case 'yellow':
        this.openMenu('audio');
        return;
      case 'green':
        this.openMenu('subs');
        return;
      case 'red':
        this.openMenu('quality');
        return;
    }

    if (this.menuOpen) {
      if (a === 'up') this.menuIndex = (this.menuIndex + this.menuItems.length - 1) % this.menuItems.length;
      else if (a === 'down') this.menuIndex = (this.menuIndex + 1) % this.menuItems.length;
      else if (a === 'ok') return this.chooseMenu(this.menuIndex);
      else if (a === 'back' || a === 'left') return this.closeMenu();
      this.renderMenu();
      return;
    }

    if (!osdVisible) {
      if (a === 'left') this.seekBy(-SEEK_STEP);
      else if (a === 'right') this.seekBy(SEEK_STEP);
      else if (a === 'ok') this.togglePlay();
      else if (a === 'back') return this.exit();
      else {
        this.focus = -1;
        this.showOsd();
      }
      return;
    }

    switch (a) {
      case 'left':
        if (this.focus < 0) this.seekBy(-SEEK_STEP);
        else this.focus = Math.max(0, this.focus - 1);
        break;
      case 'right':
        if (this.focus < 0) this.seekBy(SEEK_STEP);
        else this.focus = Math.min(this.controls.length - 1, this.focus + 1);
        break;
      case 'up':
        this.focus = -1;
        break;
      case 'down':
        if (this.focus < 0) this.focus = 0;
        break;
      case 'ok':
        if (this.focus < 0) this.togglePlay();
        else this.activate(this.controls[this.focus].dataset.act!);
        break;
      case 'back':
        this.hideOsd();
        return;
    }
    this.showOsd();
  }

  private activate(act: string): void {
    if (act === 'play') this.togglePlay();
    else if (act === 'audio') this.openMenu('audio');
    else if (act === 'subs') this.openMenu('subs');
    else if (act === 'quality') this.openMenu('quality');
    else if (act === 'exit') this.exit();
  }

  private bindPointer(): void {
    this.root.querySelectorAll<HTMLElement>('.ctl').forEach((b) =>
      b.addEventListener('click', (e) => {
        e.stopPropagation();
        this.activate(b.dataset.act!);
      }),
    );
    this.els.progress.addEventListener('click', (e) => {
      e.stopPropagation();
      const r = this.els.progress.getBoundingClientRect();
      this.seekTo(((e.clientX - r.left) / r.width) * this.engine.duration);
    });
    this.root.querySelector('.stage')!.addEventListener('click', () => {
      if (this.menuOpen) return this.closeMenu();
      if (this.osd.classList.contains('hidden')) this.showOsd();
      else this.togglePlay();
    });
    // The Magic Remote pointer jitters: only a deliberate move shows the controls.
    let anchor: { x: number; y: number } | null = null;
    this.root.addEventListener('mousemove', (e) => {
      if (!anchor || !this.osd.classList.contains('hidden')) anchor = { x: e.clientX, y: e.clientY };
      else if (Math.hypot(e.clientX - anchor.x, e.clientY - anchor.y) > 40) {
        anchor = null;
        this.showOsd();
      }
    });
  }

  private exit(): void {
    if (this.opts.onExit) this.opts.onExit();
  }

  private togglePlay(): void {
    if (this.video.paused) void this.video.play();
    else this.video.pause();
    this.showOsd(this.video.paused);
  }

  /** Accumulates repeated presses, then performs one seek. */
  private seekBy(delta: number): void {
    const base = this.pendingSeek ?? this.video.currentTime;
    this.pendingSeek = Math.max(0, Math.min(this.engine.duration - 1, base + delta));
    this.focus = -1;
    this.showOsd();
    clearTimeout(this.seekTimer);
    this.seekTimer = window.setTimeout(() => {
      if (this.pendingSeek !== null) this.seekTo(this.pendingSeek);
    }, 700);
    this.tick();
  }

  private seekTo(t: number): void {
    this.pendingSeek = null;
    if (!Number.isFinite(t)) return;
    this.video.currentTime = Math.max(0, Math.min(this.engine.duration - 0.5, t));
  }

  // --- OSD -------------------------------------------------------------------

  private showOsd(sticky = false): void {
    this.osd.classList.remove('hidden');
    this.root.classList.add('cursor', 'osd-open');
    this.renderFocus();
    clearTimeout(this.osdTimer);
    if (!sticky) this.osdTimer = window.setTimeout(() => !this.video.paused && !this.menuOpen && this.hideOsd(), OSD_TIMEOUT);
  }

  private hideOsd(): void {
    this.osd.classList.add('hidden');
    this.root.classList.remove('cursor', 'osd-open');
  }

  private renderFocus(): void {
    this.controls.forEach((c, i) => c.classList.toggle('focused', i === this.focus));
    this.els.progress.classList.toggle('focused', this.focus < 0);
  }

  private updatePlayButton(): void {
    const b = this.root.querySelector('[data-act="play"]')!;
    b.textContent = this.video.paused ? '▶' : '❚❚';
  }

  private tick(): void {
    const d = this.engine.duration || 1;
    const t = this.video.currentTime;
    const shown = this.pendingSeek ?? t;
    this.els.played.style.width = `${(shown / d) * 100}%`;
    this.els.buffered.style.width = `${(Math.min(d, this.engine.bufferedEnd) / d) * 100}%`;
    this.els.time.textContent = `${formatTime(shown)} / ${formatTime(this.engine.duration)}`;
    const label = this.els['seek-label'];
    label.classList.toggle('hidden', this.pendingSeek === null);
    if (this.pendingSeek !== null) {
      label.textContent = formatTime(this.pendingSeek);
      label.style.left = `${(this.pendingSeek / d) * 100}%`;
    }
    if (performance.now() - this.lastSave > 5000 && !this.video.paused) {
      this.lastSave = performance.now();
      savePosition(this.opts.key, t, this.engine.duration);
    }
    if (!this.debugEl.classList.contains('hidden')) this.renderDebug();
  }

  private renderDebug(): void {
    const v = this.video;
    const q = v.getVideoPlaybackQuality?.();
    const s = this.engine.stats;
    const ranges = (r: TimeRanges) => Array.from({ length: r.length }, (_, i) => `${r.start(i).toFixed(1)}-${r.end(i).toFixed(1)}`).join(' ');
    this.debugEl.textContent = [
      `t=${v.currentTime.toFixed(2)} dur=${this.engine.duration.toFixed(1)} rs=${v.readyState} ns=${v.networkState} paused=${v.paused}`,
      `buffered: ${ranges(v.buffered)}`,
      `video ${v.videoWidth}x${v.videoHeight} dropped=${q?.droppedVideoFrames ?? '?'}/${q?.totalVideoFrames ?? '?'}`,
      `read ${(s.readPos / 1e6).toFixed(0)} MB, ${s.requests} req, last ${s.lastChunkMs} ms, total ${(s.bytesRead / 1e6).toFixed(0)} MB`,
      `audio pid 0x${this.engine.audioPid.toString(16)} subs pid ${this.subtitlePid >= 0 ? '0x' + this.subtitlePid.toString(16) : '-'}`,
      navigator.userAgent,
    ].join('\n');
  }

  private toast(msg: string, ms = 3000): void {
    this.toastEl.textContent = msg;
    this.toastEl.classList.remove('hidden');
    clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => this.toastEl.classList.add('hidden'), ms);
  }

  private fail(msg: string, e?: unknown): void {
    const detail = e instanceof Error ? e.message : e ? String(e) : '';
    this.opts.log?.(`ERROR ${msg}: ${detail}`);
    this.spinner.classList.add('hidden');
    this.toastEl.textContent = detail ? `${msg}: ${detail}` : msg;
    this.toastEl.classList.remove('hidden');
    clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => this.toastEl.classList.add('hidden'), 10000);
  }
}
