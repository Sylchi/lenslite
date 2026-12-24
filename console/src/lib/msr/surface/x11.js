/**
 * Native X11 surface over an owned synchronous AF_UNIX byte bridge.
 *
 * This is the JavaScript counterpart of `wayland.js`: it speaks the wire
 * protocol itself and asks the host only for socket bytes. Frames go out with
 * core `PutImage`, so no shared-memory file descriptor needs to cross the
 * bridge. Geometry is fixed for the life of the window, matching the surface
 * ABI used by `Window` and the frame loops.
 */

const KEY_PRESS = 2;
const BUTTON_PRESS = 4;
const CLIENT_MESSAGE = 33;

const KEY_PRESS_MASK = 1 << 0;
const BUTTON_PRESS_MASK = 1 << 2;
const EXPOSURE_MASK = 1 << 15;
const STRUCTURE_NOTIFY_MASK = 1 << 17;
const EVENT_MASK = KEY_PRESS_MASK | BUTTON_PRESS_MASK | EXPOSURE_MASK |
  STRUCTURE_NOTIFY_MASK;

const CW_BACK_PIXEL = 1 << 1;
const CW_EVENT_MASK = 1 << 11;
const GC_FOREGROUND = 1 << 2;
const GC_BACKGROUND = 1 << 3;

class Writer {
  constructor(size = 1024) {
    this.bytes = new Uint8Array(size);
    this.offset = 0;
  }

  room(extra) {
    if (this.offset + extra <= this.bytes.length) return;
    const next = new Uint8Array(Math.max(this.bytes.length * 2, this.offset + extra));
    next.set(this.bytes);
    this.bytes = next;
  }

  u8(value) {
    this.room(1);
    this.bytes[this.offset++] = value & 0xff;
    return this;
  }

  u16(value) {
    this.room(2);
    this.bytes[this.offset++] = value & 0xff;
    this.bytes[this.offset++] = (value >>> 8) & 0xff;
    return this;
  }

  u32(value) {
    this.room(4);
    this.bytes[this.offset++] = value & 0xff;
    this.bytes[this.offset++] = (value >>> 8) & 0xff;
    this.bytes[this.offset++] = (value >>> 16) & 0xff;
    this.bytes[this.offset++] = (value >>> 24) & 0xff;
    return this;
  }

  raw(data) {
    this.room(data.length);
    this.bytes.set(data, this.offset);
    this.offset += data.length;
    return this;
  }

  pad() {
    while (this.offset % 4) this.u8(0);
    return this;
  }

  /** @param {number} opcode */
  request(opcode) {
    this.u8(opcode).u8(0).u16(0);
    return this.offset - 4;
  }

  /** @param {number} start */
  finish(start) {
    const length = (this.offset - start) / 4;
    this.bytes[start + 2] = length & 0xff;
    this.bytes[start + 3] = (length >>> 8) & 0xff;
    return this.bytes.subarray(0, this.offset);
  }

  value() {
    return this.bytes.subarray(0, this.offset);
  }
}

class Reader {
  constructor(bytes) {
    this.bytes = bytes;
    this.offset = 0;
  }

  u8() { return this.bytes[this.offset++]; }
  u16() { const v = this.bytes[this.offset] | (this.bytes[this.offset + 1] << 8); this.offset += 2; return v; }
  u32() {
    const v = (this.bytes[this.offset] | (this.bytes[this.offset + 1] << 8) |
      (this.bytes[this.offset + 2] << 16) | (this.bytes[this.offset + 3] << 24)) >>> 0;
    this.offset += 4;
    return v;
  }
  skip(n) { this.offset += n; }
  take(n) { const v = this.bytes.subarray(this.offset, this.offset + n); this.offset += n; return v; }
  align() { while (this.offset % 4) this.offset++; }
}

/** Pick the AF_UNIX path for a DISPLAY value. */
export function x11SocketPath(display) {
  const value = String(display || ':0');
  const match = /^([^:]*):(\d+)(?:\.(\d+))?$/.exec(value);
  if (match) return `/tmp/.X11-unix/X${match[2]}`;
  if (value.startsWith('/')) return value;
  throw new Error(`x11: unsupported DISPLAY ${value}`);
}

/** Convert canvas RGBA bytes into the X server's 24-bit ZPixmap order. */
function imageBytes(data, width, height, bigEndian, depth) {
  const out = new Uint8Array(width * height * 4);
  const alpha = depth === 32 ? 0xff : 0;
  for (let i = 0, o = 0; i < data.length; i += 4, o += 4) {
    if (bigEndian) {
      out[o] = data[i];
      out[o + 1] = data[i + 1];
      out[o + 2] = data[i + 2];
    } else {
      out[o] = data[i + 2];
      out[o + 1] = data[i + 1];
      out[o + 2] = data[i];
    }
    out[o + 3] = alpha;
  }
  return out;
}

/**
 * Build the surface capability from a raw byte bridge.
 * @param {{open:function, send:function, recv:function, close:function}} raw
 */
export function createX11Surface(raw, options = {}) {
  if (!raw || typeof raw.open !== 'function') throw new Error('x11: no display bridge');
  const path = options.path || x11SocketPath(options.display || ':0');
  const fd = raw.open(path);
  if (!Number.isInteger(fd) || fd < 0) throw new Error(`x11: cannot connect to ${path}`);

  let inbuf = new Uint8Array(0);
  /** @type {Uint8Array[]} */
  const pendingEvents = [];
  let sequence = 0;
  let nextId = 0x10000;
  let lastError = '';
  let root = 0;
  let resourceBase = 0;
  let resourceMask = 0xffffffff;
  let whitePixel = 1;
  let blackPixel = 0;
  let visual = 0;
  let visualDepth = 0;
  let imageBigEndian = false;

  function append(chunk) {
    const next = new Uint8Array(inbuf.length + chunk.length);
    next.set(inbuf);
    next.set(chunk, inbuf.length);
    inbuf = next;
  }

  function readExact(size) {
    while (inbuf.length < size) {
      const chunk = raw.recv(fd, Math.max(size - inbuf.length, 4096), 5000);
      if (!chunk || !chunk.length) {
        throw new Error(`x11: display closed during setup${lastError ? ` (${lastError})` : ''}`);
      }
      append(chunk);
    }
    const result = inbuf.subarray(0, size);
    inbuf = inbuf.subarray(size);
    return result;
  }

  function send(writer) {
    const bytes = writer.value();
    raw.send(fd, bytes);
    sequence = (sequence + 1) & 0xffff;
    return sequence;
  }

  function expectReply(seq) {
    for (;;) {
      const bytes = readExact(32);
      if (bytes[0] !== 1) {
        // Events and errors are fixed-size packets too. Queue them for poll
        // instead of putting them back into the byte stream.
        pendingEvents.push(bytes);
        if (bytes[0] === 0) {
          lastError = `x11 error ${bytes[1]} on sequence ${bytes[2] | (bytes[3] << 8)}`;
        }
        continue;
      }
      const replySeq = bytes[2] | (bytes[3] << 8);
      if (replySeq === seq) return bytes;
      throw new Error('x11: unexpected reply sequence');
    }
  }

  function newId() {
    nextId += 1;
    return (resourceBase | (nextId & resourceMask)) >>> 0;
  }

  function handshake() {
    const request = new Writer(24);
    request.u8(0x6c).u8(0).u16(11).u16(0).u16(0).u16(0).u16(0);
    raw.send(fd, request.value());
    const first = readExact(8);
    if (first[0] !== 1) throw new Error('x11: setup rejected');
    const extra = first[6] | (first[7] << 8);
    const setup = new Uint8Array(8 + extra * 4);
    setup.set(first);
    setup.set(readExact(extra * 4), 8);
    const r = new Reader(setup);
    r.skip(8);
    r.u32(); // release
    resourceBase = r.u32();
    resourceMask = r.u32();
    r.u32(); // motion buffer size
    const vendorLen = r.u16();
    r.u16(); // max request length
    const screens = r.u8();
    const formats = r.u8();
    imageBigEndian = r.u8() === 1;
    r.skip(5); // bitmap order, scanline unit/pad, keycodes
    r.u32(); // pad
    r.take(vendorLen);
    r.align();
    for (let i = 0; i < formats; i++) r.skip(8);
    if (!screens) throw new Error('x11: no screen');
    root = r.u32();
    r.u32(); // default colormap
    whitePixel = r.u32();
    blackPixel = r.u32();
    r.u32(); // current input masks
    r.skip(8); // dimensions in mm
    r.skip(4); // installed maps
    r.take(4); // root visual; replaced below
    r.skip(3); // backing stores, save unders, root depth
    const depths = r.u8();
    for (let i = 0; i < depths; i++) {
      const depth = r.u8();
      r.u8(); // pad
      const visuals = r.u16();
      r.u32(); // pad
      for (let v = 0; v < visuals; v++) {
        const id = r.u32();
        const classCode = r.u8();
        const rgbBits = r.u8();
        r.u16();
        r.skip(16); // red/green/blue masks and trailing pad
        if (!visual && (depth === 24 || depth === 32) && classCode === 4 && rgbBits === 8) {
          visual = id;
          visualDepth = depth;
        }
      }
    }
    if (!visual) throw new Error('x11: no 24-bit TrueColor visual');
  }

  function internAtom(name) {
    const bytes = new TextEncoder().encode(name);
    const w = new Writer(16 + bytes.length);
    const start = w.request(16);
    w.u16(bytes.length).u16(0).raw(bytes).pad();
    w.finish(start);
    const seq = send(w);
    const reply = expectReply(seq);
    const reader = new Reader(reply);
    reader.skip(8);
    return reader.u32();
  }

  function changeProperty(window, property, type, format, data) {
    const w = new Writer(28 + data.length);
    const start = w.request(18);
    const length = format === 32 ? Math.ceil(data.length / 4) : data.length;
    w.u32(window).u32(property).u32(type)
      .u8(format).u8(0).u8(0).u8(0)
      .u32(length)
      .raw(data).pad();
    w.finish(start);
    send(w);
  }

  function createWindow(title, width, height) {
    const wmName = internAtom('WM_NAME');
    const string = internAtom('STRING');
    const protocols = internAtom('WM_PROTOCOLS');
    const deleteWindow = internAtom('WM_DELETE_WINDOW');

    const gc = newId();
    let req = new Writer(24);
    let start = req.request(55);
    req.u32(gc).u32(root).u32(GC_FOREGROUND | GC_BACKGROUND)
      .u32(whitePixel).u32(blackPixel);
    req.finish(start);
    send(req);

    const window = newId();
    req = new Writer(48);
    start = req.request(1);
    req.bytes[start + 1] = visualDepth;
    req.u32(window).u32(root)
      .u16(0).u16(0).u16(width).u16(height).u16(0)
      .u16(1).u32(visual)
      .u32(CW_BACK_PIXEL | CW_EVENT_MASK)
      .u32(blackPixel).u32(EVENT_MASK);
    req.finish(start);
    send(req);

    changeProperty(window, wmName, string, 8, new TextEncoder().encode(title));
    changeProperty(window, protocols, protocols, 32, u32Bytes(deleteWindow));

    req = new Writer(8);
    start = req.request(8);
    req.u32(window);
    req.finish(start);
    send(req);

    req = new Writer(8);
    start = req.request(19);
    req.finish(start);
    send(req);
    return { window, gc, width, height, closed: false, title };
  }

  function u32Bytes(value) {
    return new Uint8Array([value & 0xff, (value >>> 8) & 0xff,
      (value >>> 16) & 0xff, (value >>> 24) & 0xff]);
  }

  function present(record, data) {
    const pixels = imageBytes(data, record.width, record.height, imageBigEndian, visualDepth);
    const w = new Writer(24 + pixels.length);
    const start = w.request(72);
    w.bytes[start + 1] = 2; // ZPixmap lives in the request header data byte.
    w.u32(record.window).u32(record.gc)
      .u16(record.width).u16(record.height).u16(0).u16(0)
      .u8(0).u8(visualDepth).u16(0)
      .raw(pixels).pad();
    const length = (w.offset - start) / 4;
    w.bytes[start + 2] = length & 0xff;
    w.bytes[start + 3] = (length >>> 8) & 0xff;
    send(w);

    const flush = new Writer(4);
    const flushStart = flush.request(19);
    flush.finish(flushStart);
    send(flush);
    return 0;
  }

  function poll(record) {
    if (!pendingEvents.length) {
      // A non-blocking bridge returns an empty chunk when the socket is quiet.
      const chunk = raw.recv(fd, 4096, 0);
      if (chunk && chunk.length) append(chunk);
    }
    if (!pendingEvents.length && inbuf.length < 32) return null;
    if (!pendingEvents.length && inbuf.length >= 32) {
      pendingEvents.push(inbuf.subarray(0, 32));
      inbuf = inbuf.subarray(32);
    }
    const event = pendingEvents.shift();
    if (!event) return null;
    const type = event[0];
    if (type === KEY_PRESS) {
      return { type: 3, key: event[1], x: 0, y: 0, button: 0 };
    }
    if (type === BUTTON_PRESS) {
      const r = new Reader(event);
      r.skip(8);
      return { type: 4, x: r.u16(), y: r.u16(), button: event[1] };
    }
    // ConfigureNotify and Expose are not a close. WM_DELETE_WINDOW arrives as
    // a ClientMessage whose data[0] is the delete atom; treating every other
    // event as close would kill the window on the first expose.
    if (type === CLIENT_MESSAGE) return { type: 1, x: 0, y: 0, button: 0 };
    return null;
  }

  function closeRecord(record) {
    if (record.closed) return;
    record.closed = true;
    try {
      let w = new Writer(8);
      let start = w.request(4);
      w.u32(record.window);
      w.finish(start);
      send(w);
      w = new Writer(8);
      start = w.request(60);
      w.u32(record.gc);
      w.finish(start);
      send(w);
      w = new Writer(4);
      start = w.request(19);
      w.finish(start);
      send(w);
    } catch {
      // The display may already be gone.
    }
  }

  handshake();
  const handles = new Map();
  let next = 1;

  return {
    create(_display, title, width, height) {
      try {
        const record = createWindow(title, width, height);
        const handle = next++;
        handles.set(handle, record);
        return handle;
      } catch (error) {
        lastError = error && error.message ? error.message : String(error);
        return 0;
      }
    },
    width(handle) { return handles.get(handle)?.width || 0; },
    height(handle) { return handles.get(handle)?.height || 0; },
    present(handle, data) {
      const record = handles.get(handle);
      if (!record) return -1;
      try { return present(record, data); } catch (error) {
        lastError = error && error.message ? error.message : String(error);
        return -1;
      }
    },
    waitFrame() { return 1; },
    poll(handle) {
      const record = handles.get(handle);
      if (!record || record.closed) return null;
      const event = poll(record);
      if (event && event.type === 1) record.closed = true;
      return event;
    },
    close(handle) {
      const record = handles.get(handle);
      if (!record) return;
      closeRecord(record);
      handles.delete(handle);
      if (!handles.size) {
        try { raw.close(fd); } catch { /* already closed */ }
      }
    },
    error() { return lastError || 'x11: no error'; },
  };
}
