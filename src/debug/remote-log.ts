/**
 * Mirrors log lines (and uncaught errors) to the dev server's /__log endpoint, so problems on
 * the TV show up in the terminal on the PC. Only active in dev builds or with ?debug.
 */
export function installRemoteLog(enabled: boolean): (msg: string) => void {
  const send = (msg: string) => {
    if (!enabled) return;
    try {
      void fetch('/__log', { method: 'POST', body: msg, keepalive: true }).catch(() => {});
    } catch {
      /* ignore */
    }
  };
  const log = (msg: string) => {
    console.log(msg);
    send(msg);
  };
  if (enabled) {
    window.addEventListener('error', (e) => send(`window.onerror: ${e.message} @ ${e.filename}:${e.lineno}`));
    window.addEventListener('unhandledrejection', (e) => send(`unhandledrejection: ${String(e.reason?.stack ?? e.reason)}`));
    send(`hello from ${navigator.userAgent} viewport=${innerWidth}x${innerHeight} dpr=${devicePixelRatio}`);
  }
  return log;
}
