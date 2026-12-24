export function framebufferPoint(rect, x, y, rotated) {
  const horizontal = (x - rect.left) / rect.width;
  const vertical = (y - rect.top) / rect.height;
  const bound = (n, extent) => Math.round(Math.max(0, Math.min(1, n)) * (extent - 1));
  return rotated
    ? { x: bound(vertical, 1280), y: bound(1 - horizontal, 720) }
    : { x: bound(horizontal, 1280), y: bound(vertical, 720) };
}

export function desktopPointer(stage, image, cursor, input, onZoom) {
  const points = new Map();
  let dragged = false, multi = false, initial, center, span, wheelY = 0;
  let scale = 1, rotation = false, mode = 'cursor', enabled = false;
  let pan = { x: 0, y: 0 }, position = { x: 639, y: 359 };
  const rect = () => image.getBoundingClientRect();
  const absolute = (x, y) => framebufferPoint(rect(), x, y, rotation);
  function paint() {
    const box = rect(), origin = stage.getBoundingClientRect();
    const x = position.x / 1279, y = position.y / 719;
    cursor.style.left = (box.left - origin.left + box.width * (rotation ? 1 - y : x)) + 'px';
    cursor.style.top = (box.top - origin.top + box.height * (rotation ? x : y)) + 'px';
    cursor.hidden = !enabled || mode !== 'cursor';
  }
  function fit() {
    const w = stage.clientWidth, h = stage.clientHeight;
    if (!w || !h) return;
    const base = Math.min(w / (rotation ? 720 : 1280), h / (rotation ? 1280 : 720));
    image.style.width = base * 1280 * scale + 'px';
    image.style.height = base * 720 * scale + 'px';
    image.style.transform = 'translate(-50%, -50%) translate(' + pan.x + 'px, ' + pan.y + 'px) rotate(' + (rotation ? 90 : 0) + 'deg)';
    paint();
  }
  function zoom(next) {
    scale = Math.max(1, Math.min(4, next));
    if (scale === 1) pan = { x: 0, y: 0 };
    fit();
    onZoom?.(scale);
    return scale;
  }
  const resize = new ResizeObserver(fit);
  resize.observe(stage);
  function move(point) {
    position = point;
    paint();
    input(point);
  }
  const press = down => input({ button: 1, down });
  function reset(release = true) {
    if (dragged && release) press(false);
    dragged = multi = false;
    points.clear();
    initial = center = undefined;
    wheelY = 0;
  }
  function measure() {
    const [a, b] = points.values();
    return { span: Math.hypot(a.x - b.x, a.y - b.y), center: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 } };
  }
  stage.onpointerdown = event => {
    if ((!enabled && event.pointerType !== 'touch') || event.button !== 0 || points.size >= 2) return;
    stage.setPointerCapture(event.pointerId);
    const point = { x: event.clientX, y: event.clientY };
    points.set(event.pointerId, point);
    if (points.size === 1) initial = point;
    else {
      if (dragged) press(false);
      dragged = false;
      multi = true;
      ({ center, span } = measure());
    }
  };
  function scroll(delta) {
    const button = delta > 0 ? 5 : 4;
    input({ button, down: true });
    input({ button, down: false });
  }
  stage.onpointermove = event => {
    const previous = points.get(event.pointerId);
    if (!previous) return;
    const x = event.clientX, y = event.clientY;
    points.set(event.pointerId, { x, y });
    if (points.size === 2) {
      const next = measure();
      if (Math.abs(next.span - span) >= 3 && span > 3) {
        zoom(scale * next.span / span);
        span = next.span;
        wheelY = 0;
      } else if (scale > 1) {
        pan.x += next.center.x - center.x;
        pan.y += next.center.y - center.y;
        fit();
      } else if (enabled) {
        wheelY += center.y - next.center.y;
        if (Math.abs(wheelY) >= 32) { scroll(wheelY); wheelY = 0; }
      }
      center = next.center;
      return;
    }
    if (!enabled || multi || !initial) return;
    if (mode === 'cursor') {
      const box = rect();
      const dx = (x - previous.x) / box.width, dy = (y - previous.y) / box.height;
      move({
        x: Math.round(Math.max(0, Math.min(1279, position.x + (rotation ? dy : dx) * 1279))),
        y: Math.round(Math.max(0, Math.min(719, position.y + (rotation ? -dx : dy) * 719))),
      });
    } else {
      if (!dragged && Math.hypot(x - initial.x, y - initial.y) < 10) return;
      if (!dragged) { move(absolute(initial.x, initial.y)); press(true); dragged = true; }
      move(absolute(x, y));
    }
  };
  function up(event, cancelled) {
    if (!points.delete(event.pointerId) || points.size) return;
    if (enabled && !multi && !cancelled && initial && !dragged
      && Math.hypot(event.clientX - initial.x, event.clientY - initial.y) < 10) {
      if (mode === 'touch') move(absolute(event.clientX, event.clientY));
      else move(position);
      press(true);
      press(false);
    }
    reset();
  }
  stage.onpointerup = event => up(event, false);
  stage.onpointercancel = stage.onlostpointercapture = event => up(event, true);
  stage.addEventListener('wheel', event => {
    if (event.ctrlKey) zoom(scale + (event.deltaY < 0 ? 0.25 : -0.25));
    else if (enabled && event.deltaY) scroll(event.deltaY);
    else return;
    event.preventDefault();
  }, { passive: false });
  function drag() {
    if (!enabled || multi) return;
    if (dragged) press(false);
    else { move(position); press(true); }
    dragged = !dragged;
  }
  return {
    zoom, drag, get scale() { return scale; },
    rotate() { reset(); rotation = !rotation; zoom(1); },
    mode(next) { reset(); mode = next; paint(); },
    enable(next) { if (next !== enabled) reset(false); enabled = next; paint(); },
    close() { reset(false); resize.disconnect(); },
  };
}

export function openCommands(url, csrf, render) {
  const socket = new WebSocket(url);
  let channel, mode, lease, reason, next = 1, inflight, deadline, closed = false;
  const queue = [];
  function flush() {
    if (closed || !channel || inflight || !queue.length || socket.readyState !== WebSocket.OPEN) return;
    const message = queue.shift();
    const isInput = ['input', 'paste'].includes(message.action);
    if (isInput && mode !== 'control') return flush();
    inflight = message;
    socket.send(JSON.stringify({ csrf, channel, id: next++, ...message, ...(isInput && { lease }) }));
    // Non-ASCII text may need a keyboard remapping delay per character.
    const typingMs = message.action === 'paste' ? message.text.length * 15 : 0;
    deadline = setTimeout(() => socket.close(), 7500 + typingMs);
  }
  socket.onmessage = ({ data }) => {
    try {
      if (closed) return;
      const state = JSON.parse(data);
      if (inflight?.action === 'return' && state.mode === 'control' && state.accepted) return;
      channel = state.channel ?? channel;
      ({ mode, lease, reason } = state);
      if (mode !== 'control') {
        for (let i = queue.length - 1; i >= 0; i--)
          if (['input', 'paste'].includes(queue[i].action)) queue.splice(i, 1);
      }
      // An unsolicited revocation changes mode and discards queued input.
      // Input acknowledgements and command state responses settle one request.
      if (inflight && (inflight.action !== 'input' || state.accepted || state.error || mode !== 'control')) {
        clearTimeout(deadline);
        inflight = undefined;
      }
      render(state, Boolean(channel));
      flush();
    } catch { socket.close(); }
  };
  socket.onclose = () => {
    clearTimeout(deadline);
    queue.length = 0;
    if (!closed) render({ mode: 'view', reason: reason ?? 'Соединение для управления закрыто' }, false);
  };
  return {
    send(action, payload = {}) {
      if (closed || !channel || socket.readyState !== WebSocket.OPEN) return;
      if (inflight?.action === 'return') return;
      if (action === 'return') {
        queue.length = 0;
        // The server revokes input immediately, then waits for the current
        // X11 operation. Do not wait here for an entire multi-batch paste.
        if (inflight?.action === 'paste' || inflight?.action === 'input') {
          clearTimeout(deadline);
          inflight = undefined;
        }
      }
      const last = queue.at(-1);
      if (action === 'input' && payload.x !== undefined && last?.action === 'input' && last.x !== undefined) {
        Object.assign(last, payload);
      } else {
        if (queue.length >= 64) return socket.close(); // the server releases held input
        queue.push({ action, ...payload });
      }
      flush();
    },
    close() {
      closed = true;
      queue.length = 0;
      clearTimeout(deadline);
      socket.close();
    },
  };
}
