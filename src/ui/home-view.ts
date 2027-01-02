/**
 * Library screen: sign-in, list of episodes from Google Drive, adding files via Google Picker.
 * Fully usable with a TV remote (up/down/left/right/OK/Back) and with a mouse.
 */

import { auth } from '../drive/auth';
import { AuthRequired, FOLDER, listFolder, listFolders, listVideos, type DriveFile } from '../drive/api';
import { pickFiles } from '../drive/picker';
import { driveMode } from '../config';
import { keyAction } from './keys';
import { watchedFraction } from './storage';
import { groupVariants, ORIGINAL_LABEL, type Episode } from '../library/variants';

export interface HomeCallbacks {
  play(episode: Episode<DriveFile>, playlist: Episode<DriveFile>[]): void;
}

interface Entry {
  el: HTMLElement;
  activate(): void;
}

const fmtSize = (n?: number) => (n ? `${(n / 1e9).toFixed(2)} GB` : '');
const natural = (a: DriveFile, b: DriveFile) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' });

export class HomeView {
  readonly root: HTMLElement;
  private entries: Entry[] = [];
  private focus = 0;
  private status: HTMLElement;
  private content: HTMLElement;
  private actions: HTMLElement;
  /** Folder navigation stack (readonly mode). */
  private path: DriveFile[] = [];

  constructor(host: HTMLElement, private cb: HomeCallbacks) {
    this.root = document.createElement('div');
    this.root.className = 'home';
    this.root.innerHTML = `
      <h1>M2TS Player</h1>
      <div class="actions"></div>
      <p class="hint status"></p>
      <div class="content"></div>`;
    host.appendChild(this.root);
    this.status = this.root.querySelector('.status')!;
    this.content = this.root.querySelector('.content')!;
    this.actions = this.root.querySelector('.actions')!;
    document.addEventListener('keydown', this.onKey);
    void this.refresh();
  }

  destroy(): void {
    document.removeEventListener('keydown', this.onKey);
    this.root.remove();
  }

  // --- data -------------------------------------------------------------------

  async refresh(): Promise<void> {
    this.renderActions();
    if (!auth.token()) {
      this.setStatus(auth.known ? 'Sesja wygasła – naciśnij OK, aby zalogować się ponownie.' : 'Zaloguj się kontem Google, na którym są odcinki.');
      this.content.innerHTML = '';
      this.rebuildEntries();
      return;
    }
    this.setStatus('Wczytywanie…');
    try {
      if (driveMode() === 'readonly') await this.renderFolder();
      else await this.renderGranted();
    } catch (e) {
      if (e instanceof AuthRequired) {
        auth.signOut();
        return this.refresh();
      }
      this.setStatus(`Błąd: ${e instanceof Error ? e.message : String(e)}`, true);
    }
    this.rebuildEntries();
  }

  /** drive.file mode: every granted video, grouped by granted folders. */
  private async renderGranted(): Promise<void> {
    const [videos, folders] = await Promise.all([listVideos(), listFolders()]);
    const groups = new Map<string, { title: string; files: DriveFile[] }>();
    for (const folder of folders.sort(natural)) {
      // Picking a folder may or may not grant its children, depending on Google's rules.
      const inside = await listFolder(folder.id).catch(() => ({ videos: [] as DriveFile[], folders: [] }));
      if (inside.videos.length) groups.set(folder.id, { title: folder.name, files: inside.videos });
    }
    const loose: DriveFile[] = [];
    for (const v of videos) {
      const parent = v.parents?.[0];
      const g = parent ? groups.get(parent) : undefined;
      if (g) {
        if (!g.files.some((f) => f.id === v.id)) g.files.push(v);
      } else loose.push(v);
    }
    if (loose.length) groups.set('', { title: folders.length ? 'Pozostałe pliki' : 'Odcinki', files: loose });

    this.content.innerHTML = '';
    if (!groups.size) {
      this.setStatus('Brak odcinków. Użyj „Dodaj z Dysku” (najwygodniej na komputerze): otwórz folder i zaznacz pliki .m2ts.');
      return;
    }
    let count = 0;
    for (const g of groups.values()) count += this.renderList(g.title, g.files);
    this.setStatus(`Odcinków: ${count}`);
  }

  /** drive.readonly mode: browse folders. */
  private async renderFolder(): Promise<void> {
    const current = this.path[this.path.length - 1];
    this.content.innerHTML = '';
    let folders: DriveFile[];
    let videos: DriveFile[];
    if (current) ({ folders, videos } = await listFolder(current.id));
    else ({ folders, videos } = await listFolder('root'));
    this.setStatus(current ? this.path.map((p) => p.name).join(' / ') : 'Mój dysk');
    const ul = document.createElement('ul');
    ul.className = 'list';
    if (current) ul.appendChild(this.item('⬑ Wyżej', '', () => this.up()));
    for (const f of folders.sort(natural)) ul.appendChild(this.item(`📁 ${f.name}`, '', () => this.enter(f)));
    this.content.appendChild(ul);
    if (videos.length) this.renderList('', videos);
  }

  private enter(f: DriveFile): void {
    this.path.push(f);
    this.focus = 0;
    void this.refresh();
  }

  private up(): void {
    this.path.pop();
    this.focus = 0;
    void this.refresh();
  }

  /** Renders episodes (quality variants grouped into one entry); returns how many. */
  private renderList(title: string, files: DriveFile[]): number {
    if (title) {
      const h = document.createElement('h2');
      h.textContent = title;
      h.className = 'group';
      this.content.appendChild(h);
    }
    const ul = document.createElement('ul');
    ul.className = 'list';
    const episodes = groupVariants(files, (f) => f.name, (f) => f.size, (f) => f.parents?.[0] ?? '');
    episodes.sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: 'base' }));
    for (const ep of episodes) {
      const [best, ...smaller] = ep.variants;
      const extra = smaller.length ? ` · też ${smaller.map((v) => v.label).join(', ')}` : '';
      const label = best.label === ORIGINAL_LABEL ? '' : ` · ${best.label}`;
      const li = this.item(ep.name, `${fmtSize(best.size)}${label}${extra}`, () => this.cb.play(ep, episodes));
      const frac = watchedFraction(`drive:${best.item.id}`);
      if (frac > 0) {
        const bar = document.createElement('div');
        bar.className = 'bar';
        bar.innerHTML = `<div style="width:${Math.round(frac * 100)}%"></div>`;
        li.appendChild(bar);
      }
      ul.appendChild(li);
    }
    this.content.appendChild(ul);
    return episodes.length;
  }

  private item(name: string, meta: string, run: () => void): HTMLLIElement {
    const li = document.createElement('li');
    li.innerHTML = `<span class="name"></span><span class="meta"></span>`;
    li.querySelector('.name')!.textContent = name;
    li.querySelector('.meta')!.textContent = meta;
    (li as HTMLElement & { run?: () => void }).run = run;
    return li;
  }

  // --- actions ------------------------------------------------------------------

  private renderActions(): void {
    this.actions.innerHTML = '';
    const add = (label: string, run: () => void) => {
      const b = document.createElement('button');
      b.className = 'ctl';
      b.textContent = label;
      (b as HTMLElement & { run?: () => void }).run = run;
      this.actions.appendChild(b);
    };
    if (!auth.token()) {
      add('Zaloguj przez Google', () => void this.signIn());
      return;
    }
    add('Odśwież', () => void this.refresh());
    if (driveMode() === 'file') add('Dodaj z Dysku', () => void this.pick());
    add('Wyloguj', () => {
      auth.signOut();
      void this.refresh();
    });
  }

  private async signIn(): Promise<void> {
    try {
      await auth.signIn(auth.known ? '' : 'select_account');
    } catch (e) {
      this.setStatus(`Logowanie nieudane: ${e instanceof Error ? e.message : e}`, true);
      return;
    }
    await this.refresh();
  }

  private async pick(): Promise<void> {
    try {
      const token = await auth.ensure(300);
      const items = await pickFiles(token);
      if (items.length) {
        const folders = items.filter((i) => i.mimeType === FOLDER).length;
        this.setStatus(`Dodano: ${items.length - folders} plików, ${folders} folderów. Odświeżanie…`);
        await this.refresh();
      }
    } catch (e) {
      this.setStatus(`Nie udało się otworzyć wyboru plików: ${e instanceof Error ? e.message : e}`, true);
    }
  }

  private setStatus(text: string, error = false): void {
    this.status.textContent = text;
    this.status.classList.toggle('error', error);
  }

  // --- focus / keys -------------------------------------------------------------

  private rebuildEntries(): void {
    const els = Array.from(this.root.querySelectorAll<HTMLElement & { run?: () => void }>('.actions .ctl, .list li'));
    this.entries = els.map((el) => ({ el, activate: () => el.run?.() }));
    for (const e of this.entries) {
      e.el.onclick = () => e.activate();
    }
    // Start on the first episode if there is one, otherwise on the first button.
    const firstItem = this.entries.findIndex((e) => e.el.tagName === 'LI');
    if (this.focus >= this.entries.length || this.focus === 0) this.focus = firstItem >= 0 && auth.token() ? firstItem : 0;
    this.renderFocus();
  }

  private renderFocus(): void {
    this.entries.forEach((e, i) => e.el.classList.toggle('focused', i === this.focus));
    this.entries[this.focus]?.el.scrollIntoView({ block: 'nearest' });
  }

  private onKey = (e: KeyboardEvent): void => {
    const a = keyAction(e);
    if (!a || !this.entries.length) return;
    const cur = this.entries[this.focus]?.el;
    const isButton = cur?.tagName === 'BUTTON';
    switch (a) {
      case 'down':
        this.focus = Math.min(this.entries.length - 1, isButton ? this.firstItemIndex() : this.focus + 1);
        break;
      case 'up':
        this.focus = isButton ? this.focus : Math.max(0, this.focus - 1);
        if (!isButton && this.entries[this.focus].el.tagName === 'BUTTON') this.focus = 0;
        break;
      case 'left':
        if (isButton) this.focus = Math.max(0, this.focus - 1);
        break;
      case 'right':
        if (isButton && this.entries[this.focus + 1]?.el.tagName === 'BUTTON') this.focus++;
        break;
      case 'ok':
      case 'play':
      case 'playpause':
        this.entries[this.focus]?.activate();
        break;
      case 'back':
        if (this.path.length) this.up();
        else return; // let the browser handle Back (leave the app)
        break;
      default:
        return;
    }
    e.preventDefault();
    this.renderFocus();
  };

  private firstItemIndex(): number {
    const i = this.entries.findIndex((e) => e.el.tagName === 'LI');
    return i >= 0 ? i : this.focus;
  }
}
