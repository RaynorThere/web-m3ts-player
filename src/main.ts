import { HttpSource } from './io/source';
import { PlayerView } from './ui/player-view';
import { installRemoteLog } from './debug/remote-log';

const app = document.getElementById('app')!;
const params = new URLSearchParams(location.search);
const log = installRemoteLog(import.meta.env.DEV || params.has('debug'));

/** Dev/testing entry: ?src=<url of an .m2ts served with Range support>. */
function playUrl(src: string): void {
  const name = decodeURIComponent(src.split('/').pop() ?? src);
  const view = new PlayerView(app, new HttpSource(src, name), {
    title: name,
    key: `url:${src}`,
    log,
  });
  (window as any).__player = view;
  void view.start();
}

const src = params.get('src');
if (src) playUrl(src);
else app.innerHTML = '<div class="home"><h1>M2TS Player</h1><p class="hint">Brak pliku. Dodaj ?src=… do adresu.</p></div>';
