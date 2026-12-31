import { HttpSource } from './io/source';
import { PlayerView } from './ui/player-view';
import { HomeView } from './ui/home-view';
import { installRemoteLog } from './debug/remote-log';
import { driveSource, type DriveFile } from './drive/api';
import { auth } from './drive/auth';
import { runProbe } from './debug/probe';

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

const src = params.get('src');
if (params.has('probe')) void runProbe(app, log);
else if (src) playUrl(src);
else home();
