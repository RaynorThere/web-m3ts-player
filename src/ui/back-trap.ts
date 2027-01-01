/**
 * The webOS browser never delivers the remote's Back key (461) to the page: it goes back in
 * history instead. Keep one extra history entry and turn its popstate into a Back keydown for
 * the current view; if no view handles it (nothing to close or leave), really go back.
 */

const BACK = 461;

export function installBackTrap(): void {
  let lastRealBack = -Infinity;
  let leaving = false;

  // A firmware that does send the key as well must not get Back twice.
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.keyCode === BACK && e.isTrusted) lastRealBack = performance.now();
    },
    true,
  );

  const arm = () => history.pushState({ backTrap: true }, '');
  if (!history.state?.backTrap) {
    history.replaceState({ backTrap: false }, '');
    arm();
  }

  window.addEventListener('popstate', () => {
    if (leaving || history.state?.backTrap) return;
    if (performance.now() - lastRealBack < 500) {
      arm();
      return;
    }
    const e = new KeyboardEvent('keydown', { bubbles: true, cancelable: true });
    Object.defineProperty(e, 'keyCode', { get: () => BACK });
    document.dispatchEvent(e);
    if (e.defaultPrevented) arm();
    else {
      leaving = true;
      history.back();
    }
  });
}
