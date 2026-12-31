/**
 * Dev-only: executes test commands relayed by the dev server (POST /__cmd from the PC), so a TV
 * can be driven from the PC: `key <keyCode>` simulates a remote key, `open <url>` navigates.
 */
export function installRemoteCommands(log: (msg: string) => void): void {
  const run = (cmd: string) => {
    // The TV browser opens a new tab per launch; tabs left in the background are blanked so
    // they stop playing and polling.
    if (document.hidden) {
      location.href = 'about:blank';
      return;
    }
    const [name, arg = ''] = cmd.trim().split(/\s+(.*)/s);
    if (name === 'key') {
      const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true });
      const code = Number(arg);
      Object.defineProperty(e, 'keyCode', { get: () => code });
      document.dispatchEvent(e);
    } else if (name === 'open') location.href = arg;
    else log(`unknown command: ${cmd}`);
  };
  const poll = async (): Promise<void> => {
    for (;;) {
      try {
        const res = await fetch('/__cmd', { cache: 'no-store' });
        if (res.status === 200) run(await res.text());
      } catch {
        await new Promise((r) => setTimeout(r, 2000));
      }
    }
  };
  void poll();
}
