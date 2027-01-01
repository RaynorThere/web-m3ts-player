/**
 * A page the webOS browser opens does not get keyboard focus (the browser's own UI keeps it)
 * until the user clicks into it with the Magic Remote pointer; until then no remote key reaches
 * the page. While the page has no focus, a full-screen layer asks for that click and swallows
 * it, so it cannot activate whatever happens to be under the pointer.
 */
export function installFocusGate(): void {
  const gate = document.createElement('div');
  gate.className = 'focus-gate hidden';
  gate.innerHTML = '<div>Kliknij kursorem pilota, aby sterować przyciskami</div>';
  document.body.appendChild(gate);

  const update = () => gate.classList.toggle('hidden', document.hasFocus());
  gate.addEventListener('click', (e) => {
    e.stopPropagation();
    e.preventDefault();
    gate.classList.add('hidden');
  });
  window.addEventListener('focus', update);
  // Short losses of focus (volume overlay, notifications) should not flash the layer.
  window.addEventListener('blur', () => setTimeout(update, 1500));
  update();
}
