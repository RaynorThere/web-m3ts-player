import { decodeRle, type DisplaySet, type PgsTrack } from '../pgs/pgs';

/** Polling period. A timer, not requestAnimationFrame: webOS throttles rAF to ~1 Hz while only
 * the (hardware-plane) video changes, which would make subtitles up to a second late. */
const TICK_MS = 40;

/** Draws the active PGS display set onto a canvas laid over the video. */
export class SubtitleRenderer {
  /** Diagnostics: called with each drawn set's lateness. */
  static onDraw?: (msg: string) => void;
  private track: PgsTrack | null = null;
  private shown: DisplaySet | undefined;
  private ctx: CanvasRenderingContext2D;
  private timer = 0;

  constructor(private video: HTMLVideoElement, private canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d')!;
    this.timer = window.setInterval(() => this.render(), TICK_MS);
  }

  setTrack(track: PgsTrack | null): void {
    this.track = track;
    this.draw(undefined);
  }

  destroy(): void {
    clearInterval(this.timer);
  }

  private render(): void {
    const set = this.track?.activeAt(this.video.currentTime);
    if (set === this.shown) return;
    this.draw(set);
    if (set && SubtitleRenderer.onDraw) SubtitleRenderer.onDraw(`subtitle at ${set.time.toFixed(2)} drawn ${((this.video.currentTime - set.time) * 1000).toFixed(0)}ms late`);
  }

  private draw(set: DisplaySet | undefined): void {
    this.shown = set;
    const { canvas, ctx } = this;
    if (!set) {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      return;
    }
    if (canvas.width !== set.screenWidth || canvas.height !== set.screenHeight) {
      canvas.width = set.screenWidth;
      canvas.height = set.screenHeight;
    } else {
      ctx.clearRect(0, 0, canvas.width, canvas.height);
    }
    for (const bmp of set.bitmaps) {
      const img = decodeRle(bmp, set.palette);
      if (bmp.crop) {
        const c = bmp.crop;
        ctx.putImageData(img, bmp.x - c.x, bmp.y - c.y, c.x, c.y, c.width, c.height);
      } else {
        ctx.putImageData(img, bmp.x, bmp.y);
      }
    }
  }
}
