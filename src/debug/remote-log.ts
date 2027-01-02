/**
 * Mirrors log lines (and uncaught errors) to the dev server's /__log endpoint, so problems on
 * the TV show up in the terminal on the PC. Only active in dev builds or with ?debug.
 */
export function installRemoteLog(enabled: boolean): (msg: string) => void {
  const page = Math.random().toString(36).slice(2, 6);
  const send = (msg: string) => {
    if (!enabled) return;
    try {
      void fetch('/__log', { method: 'POST', body: `[${page} ${(performance.now() / 1000).toFixed(2)}] ${msg}`, keepalive: true }).catch(() => {});
    } catch {
      /* ignore */
    }
  };
  const log = (msg: string) => {
    console.log(msg);
    send(msg);
  };
  if (enabled) {
    let foreign = 0;
    window.addEventListener('error', (e) => {
      // "Script error." without a file comes from a cross-origin script the browser hides all details
      // of (on webOS: its own scripts, reacting to remote keys). Nothing to act on: count it only.
      if (!e.filename && /^Script error\.?$/.test(e.message)) {
        if (++foreign === 1 || foreign % 50 === 0) send(`cross-origin script error #${foreign} (details hidden by the browser; not from this app)`);
        return;
      }
      send(`window.onerror: ${e.message} @ ${e.filename}:${e.lineno}`);
    });
    window.addEventListener('unhandledrejection', (e) => send(`unhandledrejection: ${String(e.reason?.stack ?? e.reason)}`));
    send(`hello from ${navigator.userAgent} viewport=${innerWidth}x${innerHeight} dpr=${devicePixelRatio}`);
  }
  return log;
}
