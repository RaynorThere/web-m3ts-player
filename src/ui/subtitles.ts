import { decodeRle, type DisplaySet, type PgsTrack } from '../pgs/pgs';

/** Draws the active PGS display set onto a canvas laid over the video. */
export class SubtitleRenderer {
  private track: PgsTrack | null = null;
  private shown: DisplaySet | undefined;
  private ctx: CanvasRenderingContext2D;
  private raf = 0;

  constructor(private video: HTMLVideoElement, private canvas: HTMLCanvasElement) {
    this.ctx = canvas.getContext('2d')!;
    const tick = () => {
      this.render();
      this.raf = requestAnimationFrame(tick);
    };
    this.raf = requestAnimationFrame(tick);
  }

  setTrack(track: PgsTrack | null): void {
    this.track = track;
    this.draw(undefined);
  }

  destroy(): void {
    cancelAnimationFrame(this.raf);
  }

  private render(): void {
    const set = this.track?.activeAt(this.video.currentTime);
    if (set !== this.shown) this.draw(set);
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
