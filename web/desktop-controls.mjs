// The enclosing desktop view supplies the authenticated connection and feeds
// its server responses back to render. A click alone never changes ownership.
export function controlButtons(container, send) {
  function button(label, action) {
    const element = container.ownerDocument.createElement('button');
    element.type = 'button';
    element.textContent = label;
    element.disabled = true;
    element.onclick = () => {
      if (element.disabled || element.hidden) return;
      take.disabled = pause.disabled = release.disabled = true;
      send(action, action === 'return' ? { pauseId, lease } : {});
    };
    container.append(element);
    return element;
  }
  let pauseId, lease;
  const take = button('Взять управление', 'control');
  const pause = button('Пауза', 'pause');
  const release = button('Вернуть агенту', 'return');
  return function render(state) {
    ({ pauseId, lease } = state);
    take.hidden = !['view', 'paused'].includes(state.mode);
    pause.hidden = state.mode !== 'view';
    release.hidden = !['control', 'paused'].includes(state.mode);
    take.disabled = pause.disabled = !!state.reason;
    release.disabled = !pauseId || (state.mode === 'control' && !lease);
  };
}
