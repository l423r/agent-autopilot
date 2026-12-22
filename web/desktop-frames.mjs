// The view-only gateway accepts Raw rectangles at the fixed server resolution.
// Request the next update after displaying the preceding one.
const width = 1280, height = 720;
const version = new TextEncoder().encode('RFB 003.008\n');

export function streamFrames(canvas, url, status) {
  canvas.width = width;
  canvas.height = height;
  const context = canvas.getContext('2d', { alpha: false });
  const socket = new WebSocket(url);
  socket.binaryType = 'arraybuffer';
  const scratch = new Uint8Array(width * height * 4 + 1024);
  let length = 0, offset = 0, requested, timer, rectangles = 0, pixels = 0;
  let step = 'version', nameSize, rect, closed = false;
  const connectTimer = setTimeout(() => socket.close(), 8000);
  const bytes = (...data) => socket.send(Uint8Array.from(data));
  function update(incremental) {
    requested = true;
    bytes(3, incremental ? 1 : 0, 0, 0, 0, 0, width >> 8, width & 255, height >> 8, height & 255);
  }
  function parse() {
    function take(count) {
      if (length - offset < count) return;
      const start = offset;
      offset += count;
      return new DataView(scratch.buffer, start, count);
    }
    function expect(ok) { if (!ok) throw new Error('Invalid framebuffer response'); }

    if (step === 'version') {
      const field = take(version.length);
      if (!field) return false;
      expect(version.every((byte, i) => byte === field.getUint8(i)));
      socket.send(version);
      step = 'security';
    } else if (step === 'security') {
      const field = take(2);
      if (!field) return false;
      expect(field.getUint16(0) === 257);
      bytes(1);
      step = 'auth';
    } else if (step === 'auth') {
      const field = take(4);
      if (!field) return false;
      expect(field.getUint32(0) === 0);
      bytes(1);
      step = 'init';
    } else if (step === 'init') {
      const field = take(24);
      if (!field) return false;
      nameSize = field.getUint32(20);
      expect(field.getUint16(0) === width && field.getUint16(2) === height && nameSize <= 256);
      step = 'name';
    } else if (step === 'name') {
      if (!take(nameSize)) return false;
      bytes(0, 0, 0, 0, 32, 24, 0, 1, 0, 255, 0, 255, 0, 255, 0, 8, 16, 0, 0, 0);
      bytes(2, 0, 0, 1, 0, 0, 0, 0);
      step = 'update';
      update(false);
    } else if (step === 'update') {
      const field = take(4);
      if (!field) return false;
      rectangles = field.getUint16(2);
      expect(field.getUint8(0) === 0 && requested && rectangles <= 4096);
      requested = false;
      pixels = 0;
      step = rectangles ? 'rectangle' : 'done';
    } else if (step === 'rectangle') {
      const field = take(12);
      if (!field) return false;
      const [x, y, w, h] = [0, 2, 4, 6].map(i => field.getUint16(i));
      pixels += w * h;
      expect(field.getInt32(8) === 0 && w && h && x + w <= width && y + h <= height && pixels <= width * height);
      rect = { x, y, w, h };
      step = 'pixels';
    } else if (step === 'pixels') {
      const { x, y, w, h } = rect;
      const field = take(w * h * 4);
      if (!field) return false;
      const image = context.createImageData(w, h);
      image.data.set(new Uint8Array(scratch.buffer, field.byteOffset, field.byteLength));
      for (let i = 3; i < image.data.length; i += 4) image.data[i] = 255;
      context.putImageData(image, x, y);
      step = --rectangles ? 'rectangle' : 'done';
    } else {
      clearTimeout(connectTimer);
      if (pixels) status('frame');
      step = 'update';
      timer = setTimeout(() => update(true), 500);
    }
    return true;
  }
  socket.onmessage = ({ data }) => {
    try {
      if (closed) return;
      if (length + data.byteLength > scratch.length && offset) {
        scratch.copyWithin(0, offset, length);
        length -= offset;
        offset = 0;
      }
      scratch.set(new Uint8Array(data), length);
      length += data.byteLength;
      while (parse()) { /* drain all complete protocol messages */ }
      if (offset === length) offset = length = 0;
    } catch { socket.close(); }
  };
  socket.onclose = () => {
    clearTimeout(connectTimer);
    clearTimeout(timer);
    if (!closed) status('lost');
  };
  return () => {
    closed = true;
    clearTimeout(connectTimer);
    clearTimeout(timer);
    socket.close();
    context.clearRect(0, 0, width, height);
  };
}
