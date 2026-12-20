import { connect } from 'node:net';
import { PNG } from 'pngjs';

const version = Buffer.from('RFB 003.008\n');
const security = Buffer.from([1, 1]);
const success = Buffer.alloc(4);
const shared = Buffer.from([1]);
// noVNC 24-bit true colour, R G B padding, little endian.
const format = Buffer.from('000000002018000100ff00ff00ff000810000000', 'hex');
const raw = Buffer.from([2, 0, 0, 1, 0, 0, 0, 0]);
const width = 1280, height = 720;

function requireValid(value) {
  if (!value) throw new Error('Invalid RFB message');
}

// A WebSocket message may span several RFB messages or only part of one.
// No client bytes are forwarded until a whole allowed message is validated.
export function viewMessages(send) {
  let phase = 0, pending = Buffer.alloc(0);
  return chunk => {
    pending = Buffer.concat([pending, chunk]);
    let messages = 0;
    while (pending.length) {
      requireValid(++messages <= 64);
      let size, message;
      if (phase < 3) {
        const expected = [version, shared, shared][phase];
        size = expected.length;
        if (pending.length < size) return;
        requireValid(pending.subarray(0, size).equals(expected));
        phase++;
        message = expected;
      } else if (pending[0] === 0) {
        size = format.length;
        if (pending.length < size) return;
        requireValid(pending.subarray(0, size).equals(format));
        message = format;
      } else if (pending[0] === 2) {
        if (pending.length < 4) return;
        size = 4 + pending.readUInt16BE(2) * 4;
        requireValid(size <= 1028);
        if (pending.length < size) return;
        // Never negotiate clipboard, file transfer, resize, chat or other extensions.
        const encodings = new Set();
        for (let i = 4; i < size; i += 4) {
          const code = pending.readInt32BE(i);
          if ([0, 1, 5, 7, 16, -239].includes(code)) encodings.add(code);
        }
        encodings.add(0);
        message = Buffer.alloc(4 + encodings.size * 4);
        message[0] = 2;
        message.writeUInt16BE(encodings.size, 2);
        let offset = 4;
        for (const code of encodings) offset = message.writeInt32BE(code, offset);
      } else if (pending[0] === 3) {
        size = 10;
        if (pending.length < size) return;
        const w = pending.readUInt16BE(6), h = pending.readUInt16BE(8);
        requireValid(pending[1] <= 1 && w && h && pending.readUInt16BE(2) + w <= width && pending.readUInt16BE(4) + h <= height);
        message = pending.subarray(0, size);
      } else requireValid(false);
      send(message);
      pending = pending.subarray(size);
    }
  };
}

export function relay(ws, path, authorized) {
  const upstream = connect(path);
  const close = () => {
    clearInterval(timer);
    upstream.destroy();
    ws.terminate();
  };
  const timer = setInterval(() => { if (!authorized()) close(); }, 250);
  const receive = viewMessages(message => {
    requireValid(authorized() && upstream.writableLength < 65536);
    upstream.write(message);
  });
  ws.on('message', (data, binary) => {
    try {
      requireValid(binary && authorized());
      receive(data);
    } catch { close(); }
  });
  ws.on('error', close).on('close', close);
  upstream.on('error', close).on('close', close);
  upstream.on('data', data => {
    if (!authorized() || ws.readyState !== ws.OPEN) return close();
    upstream.pause();
    ws.send(data, error => error ? close() : upstream.resume());
  });
}

// Independent one-shot RFB client. Request only Raw rectangles, never save a
// file, and reject partial, oversized or non-frame responses.
export async function snapshot(path, authorized, res) {
  const socket = connect(path);
  const stop = () => socket.destroy();
  const timer = setTimeout(stop, 8000);
  const watch = setInterval(() => { if (!authorized()) stop(); }, 250);
  res.once('close', stop);
  const chunks = socket[Symbol.asyncIterator]();
  let rest = Buffer.alloc(0);
  async function read(size) {
    const out = Buffer.alloc(size);
    for (let pos = 0; pos < size;) {
      if (!rest.length) {
        const next = await chunks.next();
        requireValid(!next.done && authorized());
        rest = next.value;
      }
      const n = rest.copy(out, pos);
      pos += n;
      rest = rest.subarray(n);
    }
    return out;
  }
  try {
    for (const [expected, reply] of [[version, version], [security, shared], [success, shared]]) {
      requireValid((await read(expected.length)).equals(expected));
      socket.write(reply);
    }
    const init = await read(24);
    requireValid(init.readUInt16BE(0) === width && init.readUInt16BE(2) === height && init.readUInt32BE(20) <= 256);
    await read(init.readUInt32BE(20));
    const request = Buffer.alloc(10);
    request[0] = 3;
    request.writeUInt16BE(width, 6);
    request.writeUInt16BE(height, 8);
    socket.write(Buffer.concat([format, raw, request]));
    const header = await read(4);
    const count = header.readUInt16BE(2);
    requireValid(header[0] === 0 && count <= 4096);
    const image = new PNG({ width, height });
    let pixels = 0;
    for (let i = 0; i < count; i++) {
      const rect = await read(12);
      const x = rect.readUInt16BE(), y = rect.readUInt16BE(2), w = rect.readUInt16BE(4), h = rect.readUInt16BE(6);
      pixels += w * h;
      requireValid(!rect.readInt32BE(8) && w && h && x + w <= width && y + h <= height && pixels <= width * height);
      const data = await read(w * h * 4);
      for (let row = 0; row < h; row++) {
        data.copy(image.data, ((y + row) * width + x) * 4, row * w * 4, (row + 1) * w * 4);
      }
    }
    requireValid(pixels === width * height && authorized());
    for (let i = 3; i < image.data.length; i += 4) image.data[i] = 255;
    return PNG.sync.write(image, { deflateLevel: 3 });
  } finally {
    clearTimeout(timer);
    clearInterval(watch);
    res.off('close', stop);
    stop();
  }
}
