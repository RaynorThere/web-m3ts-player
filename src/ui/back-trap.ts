/**
 * The webOS browser never delivers the remote's Back key (461) to the page: it goes back in
 * history instead (and offers to close the browser at the start of history). So the page keeps
 * a few extra history entries of its own and turns each step back into a Back keydown for the
 * current view; if no view handles it (nothing to close or leave), it really goes back.
 *
 * Chrome skips, on Back, entries whose page added the next entry without user activation (the
 * "history manipulation intervention"), so entries are only added from a real key press or click.
 */

const BACK = 461;
/** Entries kept above the page's own entry: enough for several Back presses in a row. */
const DEPTH = 20;

interface TrapState {
  trapDepth: number;
}

const depthOf = (state: unknown): number => (state as TrapState | null)?.trapDepth ?? 0;

export function installBackTrap(): void {
  let lastRealBack = -Infinity;
  let leaving = false;
  if (typeof history.state?.trapDepth !== 'number') history.replaceState({ trapDepth: 0 } satisfies TrapState, '');
  let depth = depthOf(history.state);

  const refill = (e: Event) => {
    if (!e.isTrusted || leaving) return;
    if (e instanceof KeyboardEvent && e.keyCode === BACK) lastRealBack = performance.now();
    while (depth < DEPTH) history.pushState({ trapDepth: ++depth } satisfies TrapState, '');
  };
  // Capture phase, so this runs before the views handle the input.
  for (const type of ['keydown', 'pointerdown', 'click']) document.addEventListener(type, refill, true);

  window.addEventListener('popstate', () => {
    const now = depthOf(history.state);
    const stepsBack = depth - now;
    depth = now;
    if (leaving || stepsBack <= 0) return; // forward navigation, or our own history.go()
    // A firmware that does deliver the key as well must not get Back twice.
    if (performance.now() - lastRealBack < 500) return;
    const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true });
    Object.defineProperty(e, 'keyCode', { get: () => BACK });
    document.dispatchEvent(e);
    if (!e.defaultPrevented) {
      leaving = true;
      history.go(-(now + 1)); // to the page before this one
    }
  });

  // Take keyboard focus, so the first remote key after opening the page reaches it.
  window.focus();
}
