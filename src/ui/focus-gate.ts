/**
 * A page the webOS browser opens does not get keyboard focus (the browser's own UI keeps it)
 * until the user clicks into it with the Magic Remote pointer; until then no remote key reaches
 * the page. While the page has no focus, a full-screen layer asks for that click and swallows
 * it, so it cannot activate whatever happens to be under the pointer.
 */
export function installFocusGate(log?: (msg: string) => void): void {
  const gate = document.createElement('div');
  gate.className = 'focus-gate hidden';
  gate.innerHTML = '<div>Kliknij kursorem pilota, aby sterować przyciskami</div>';
  document.body.appendChild(gate);

  const update = () => {
    const hide = document.hasFocus();
    if (hide === gate.classList.contains('hidden')) return;
    gate.classList.toggle('hidden', hide);
    log?.(`focus gate ${hide ? 'hidden' : 'shown'}`);
  };
  gate.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();
    gate.classList.add('hidden');
    log?.('focus gate clicked');
  });
  window.addEventListener('focus', update);
  // Polled too: a page that never had focus gets no blur event, and hasFocus() can still be
  // true while the script starts. The delay also keeps short losses of focus (volume overlay,
  // notifications) from flashing the layer.
  let lost = 0;
  setInterval(() => {
    if (document.hasFocus()) lost = 0;
    else lost++;
    if (lost === 0 || lost >= 2) update();
  }, 1000);
}
