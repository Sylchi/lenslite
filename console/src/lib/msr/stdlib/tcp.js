/**
 * Pure-JS TCP segments and a userspace reliable stream.
 *
 * `parseTcpSegment`/`buildTcpSegment` are the wire codec. `TcpConnection` is a
 * small TCP state machine: handshake, ordered delivery, duplicate/out-of-order
 * handling, ACKs, retransmission and closing. It does not own an external socket;
 * the caller supplies a `send(segment)` callback and feeds received segments
 * to `receive(segment, now)`. `netstack.js` wires that to Ethernet/IP.
 *
 * Sequence numbers are unsigned 32-bit values and wrap normally.
 */

import { concatBytes, toBytes } from './bytes.js';
import {
  parseAddress, pseudoHeaderChecksum, readUint16BE, readUint32BE,
  writeUint16BE, writeUint32BE,
} from './ip.js';
import { randomBytes } from './random.js';

export const TCP_FLAG = Object.freeze({
  FIN: 0x01,
  SYN: 0x02,
  RST: 0x04,
  PSH: 0x08,
  ACK: 0x10,
  URG: 0x20,
  ECE: 0x40,
  CWR: 0x80,
  NS: 0x100,
});

export const TCP_STATE = Object.freeze({
  CLOSED: 'CLOSED',
  LISTEN: 'LISTEN',
  SYN_SENT: 'SYN_SENT',
  SYN_RECEIVED: 'SYN_RECEIVED',
  ESTABLISHED: 'ESTABLISHED',
  FIN_WAIT_1: 'FIN_WAIT_1',
  FIN_WAIT_2: 'FIN_WAIT_2',
  CLOSE_WAIT: 'CLOSE_WAIT',
  CLOSING: 'CLOSING',
  LAST_ACK: 'LAST_ACK',
  TIME_WAIT: 'TIME_WAIT',
});

const OPTION_EOL = 0;
const OPTION_NOP = 1;
const OPTION_MSS = 2;
const OPTION_WSCALE = 3;
const OPTION_SACK_PERMITTED = 4;
const OPTION_SACK = 5;
const OPTION_TIMESTAMPS = 8;
const OPTION_FAST_OPEN = 34;

/** @param {number} a @param {number} b @returns {number} */
const min = (a, b) => (a < b ? a : b);

/** @param {number} value @returns {number} */
function u32(value) {
  return value >>> 0;
}

/** @param {number} a @param {number} b @returns {boolean} */
function seqLt(a, b) {
  return ((a - b) >>> 0) > 0x7fffffff;
}

/** @param {number} a @param {number} b @returns {boolean} */
function seqLeq(a, b) {
  return a === b || seqLt(a, b);
}

/** @param {number} a @param {number} b @returns {number} signed distance */
function seqDiff(a, b) {
  return (a - b) | 0;
}

/** @param {Uint8Array} data @param {number} offset @param {number} length @returns {number} */
function readUint(data, offset, length) {
  let value = 0;
  for (let i = 0; i < length; i++) value = value * 256 + data[offset + i];
  return value;
}

/**
 * Parse TCP options into a list plus the common typed values.
 * @param {Uint8Array} data
 * @returns {{options: object[], mss: number|null, windowScale: number|null,
 *   sackPermitted: boolean, timestamps: {tsval: number, tsecr: number}|null,
 *   sack: {left: number, right: number}[]}}
 */
export function parseTcpOptions(data) {
  const options = [];
  let mss = null;
  let windowScale = null;
  let sackPermitted = false;
  let timestamps = null;
  const sack = [];
  let offset = 0;
  while (offset < data.length) {
    const kind = data[offset++];
    if (kind === OPTION_EOL) break;
    if (kind === OPTION_NOP) {
      options.push({ kind, length: 1 });
      continue;
    }
    if (offset >= data.length) throw new Error('tcp: truncated option length');
    const length = data[offset++];
    if (length < 2 || offset + length - 2 > data.length) {
      throw new Error('tcp: invalid TCP option length');
    }
    const body = data.subarray(offset, offset + length - 2);
    offset += length - 2;
    const option = { kind, length, data: body };
    if (kind === OPTION_MSS && length === 4) {
      mss = readUint16BE(body, 0);
      option.mss = mss;
    } else if (kind === OPTION_WSCALE && length === 3) {
      windowScale = body[0];
      option.windowScale = windowScale;
    } else if (kind === OPTION_SACK_PERMITTED && length === 2) {
      sackPermitted = true;
      option.sackPermitted = true;
    } else if (kind === OPTION_TIMESTAMPS && length === 10) {
      timestamps = { tsval: readUint32BE(body, 0), tsecr: readUint32BE(body, 4) };
      option.timestamps = timestamps;
    } else if (kind === OPTION_SACK && length >= 10 && (length - 2) % 8 === 0) {
      for (let i = 0; i + 8 <= body.length; i += 8) {
        sack.push({ left: readUint32BE(body, i), right: readUint32BE(body, i + 4) });
      }
      option.sack = sack;
    }
    options.push(option);
  }
  return { options, mss, windowScale, sackPermitted, timestamps, sack };
}

/**
 * Encode TCP options and pad to a four-byte boundary.
 * @param {object} options
 * @returns {Uint8Array}
 */
export function buildTcpOptions(options = {}) {
  const parts = [];
  const push = (bytes) => parts.push(Uint8Array.from(bytes));
  if (options.mss != null) {
    push([OPTION_MSS, 4, (options.mss >>> 8) & 0xff, options.mss & 0xff]);
  }
  if (options.sackPermitted) push([OPTION_SACK_PERMITTED, 2]);
  if (options.windowScale != null) push([OPTION_WSCALE, 3, options.windowScale & 0xff]);
  if (options.timestamps) {
    const tsval = options.timestamps.tsval >>> 0;
    const tsecr = options.timestamps.tsecr >>> 0;
    push([OPTION_TIMESTAMPS, 10,
      (tsval >>> 24) & 0xff, (tsval >>> 16) & 0xff, (tsval >>> 8) & 0xff, tsval & 0xff,
      (tsecr >>> 24) & 0xff, (tsecr >>> 16) & 0xff, (tsecr >>> 8) & 0xff, tsecr & 0xff]);
  }
  if (options.sack && options.sack.length) {
    const blocks = options.sack.length;
    const length = 2 + blocks * 8;
    const bytes = new Uint8Array(length);
    bytes[0] = OPTION_SACK;
    bytes[1] = length;
    for (let i = 0; i < blocks; i++) {
      writeUint32BE(bytes, 2 + i * 8, options.sack[i].left);
      writeUint32BE(bytes, 6 + i * 8, options.sack[i].right);
    }
    parts.push(bytes);
  }
  if (options.fastOpen) {
    const cookie = toBytes(options.fastOpen);
    push([OPTION_FAST_OPEN, cookie.length + 2, ...cookie]);
  }
  let total = 0;
  for (const part of parts) total += part.length;
  const padding = (4 - (total % 4)) % 4;
  if (padding) parts.push(new Uint8Array(padding));
  return concatBytes(...parts);
}

/**
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 * @param {{src?: any, dst?: any}} [context]
 * @returns {object}
 */
export function parseTcpSegment(input, context = {}) {
  const data = toBytes(input);
  if (data.length < 20) throw new Error('tcp: segment shorter than 20 bytes');
  const dataOffset = data[12] >>> 4;
  if (dataOffset < 5) throw new Error('tcp: invalid data offset');
  const headerLength = dataOffset * 4;
  if (headerLength > data.length) throw new Error('tcp: truncated header');
  const rawFlags = ((data[12] & 0x01) << 8) | data[13];
  const options = parseTcpOptions(data.subarray(20, headerLength));
  const segment = {
    srcPort: readUint16BE(data, 0),
    dstPort: readUint16BE(data, 2),
    seq: readUint32BE(data, 4),
    ack: readUint32BE(data, 8),
    dataOffset,
    flags: rawFlags,
    fin: (rawFlags & TCP_FLAG.FIN) !== 0,
    syn: (rawFlags & TCP_FLAG.SYN) !== 0,
    rst: (rawFlags & TCP_FLAG.RST) !== 0,
    psh: (rawFlags & TCP_FLAG.PSH) !== 0,
    ackFlag: (rawFlags & TCP_FLAG.ACK) !== 0,
    urg: (rawFlags & TCP_FLAG.URG) !== 0,
    ece: (rawFlags & TCP_FLAG.ECE) !== 0,
    cwr: (rawFlags & TCP_FLAG.CWR) !== 0,
    ns: (rawFlags & TCP_FLAG.NS) !== 0,
    window: readUint16BE(data, 14),
    checksum: readUint16BE(data, 16),
    urgentPointer: readUint16BE(data, 18),
    options: options.options,
    mss: options.mss,
    windowScale: options.windowScale,
    sackPermitted: options.sackPermitted,
    timestamps: options.timestamps,
    sack: options.sack,
    headerLength,
    payload: data.subarray(headerLength),
    validChecksum: null,
  };
  if (context.src != null && context.dst != null) {
    segment.validChecksum = tcpChecksum(context.src, context.dst, data) === segment.checksum;
  }
  return segment;
}

/**
 * @param {object} segment
 * @returns {Uint8Array}
 */
export function buildTcpSegment(segment) {
  const payload = toBytes(segment.payload);
  const optionBytes = buildTcpOptions(segment.options || segment);
  if (optionBytes.length % 4 !== 0) throw new Error('tcp: options must be four-byte aligned');
  const headerLength = 20 + optionBytes.length;
  const out = new Uint8Array(headerLength + payload.length);
  writeUint16BE(out, 0, segment.srcPort);
  writeUint16BE(out, 2, segment.dstPort);
  writeUint32BE(out, 4, u32(segment.seq || 0));
  writeUint32BE(out, 8, u32(segment.ack || 0));
  out[12] = ((headerLength / 4) << 4) | (((segment.flags || 0) >>> 8) & 0x01);
  out[13] = (segment.flags || 0) & 0xff;
  writeUint16BE(out, 14, segment.window == null ? 0xffff : segment.window);
  writeUint16BE(out, 18, segment.urgentPointer || 0);
  out.set(optionBytes, 20);
  out.set(payload, headerLength);
  if (segment.src != null && segment.dst != null) {
    writeUint16BE(out, 16, tcpChecksum(segment.src, segment.dst, out));
  }
  return out;
}

/**
 * @param {any} src
 * @param {any} dst
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} segment
 * @returns {number}
 */
export function tcpChecksum(src, dst, segment) {
  const source = typeof src === 'string' ? parseAddress(src) : toBytes(src);
  const target = typeof dst === 'string' ? parseAddress(dst) : toBytes(dst);
  const data = Uint8Array.from(toBytes(segment));
  writeUint16BE(data, 16, 0);
  return pseudoHeaderChecksum(6, source, target, data);
}

/**
 * A userspace TCP connection.
 *
 * Events: `onConnect`, `onData(bytes)`, `onEnd` (peer FIN), `onClose`,
 * `onError(error)`, `onSend(segmentBytes, meta)`.
 */
export class TcpConnection {
  /**
   * @param {object} options
   */
  constructor(options = {}) {
    this.localAddress = options.localAddress == null ? null : parseAddress(options.localAddress);
    this.remoteAddress = options.remoteAddress == null ? null : parseAddress(options.remoteAddress);
    this.localPort = Number(options.localPort) >>> 0;
    this.remotePort = Number(options.remotePort) >>> 0;
    this.send = typeof options.send === 'function' ? options.send : () => {};
    this.state = TCP_STATE.CLOSED;
    this.mss = options.mss == null ? 1460 : Number(options.mss);
    this.receiveWindow = options.receiveWindow == null ? 65535 : Number(options.receiveWindow);
    this.windowScale = options.windowScale == null ? 0 : Number(options.windowScale);
    this.remoteWindowScale = 0;
    this.sndUna = u32(options.iss == null ? randomUint32() : options.iss);
    this.sndNxt = this.sndUna;
    this.sndWnd = this.receiveWindow;
    this.cwnd = this.mss;
    this.ssthresh = 65535;
    this.rcvNxt = 0;
    this.rcvWnd = this.receiveWindow;
    this.rcvMax = options.receiveBuffer == null ? 1 << 20 : Number(options.receiveBuffer);
    this.outbound = new Uint8Array(0);
    this.receiveBuffer = new Uint8Array(0);
    this.outOfOrder = [];
    this.unacked = [];
    this.finQueued = false;
    this.finSent = false;
    this.finReceived = false;
    this.pendingFin = null;
    this.passive = Boolean(options.passive);
    this.rto = options.rto == null ? 1000 : Number(options.rto);
    this.maxRto = options.maxRto == null ? 60000 : Number(options.maxRto);
    this.maxRetries = options.maxRetries == null ? 8 : Number(options.maxRetries);
    this.srtt = null;
    this.rttvar = 0;
    this.lastAck = 0;
    this.dupAcks = 0;
    this.timeWaitUntil = 0;
    this.timeWait = options.timeWait == null ? 60000 : Number(options.timeWait);
    this.onConnect = options.onConnect || (() => {});
    this.onData = options.onData || (() => {});
    this.onEnd = options.onEnd || (() => {});
    this.onClose = options.onClose || (() => {});
    this.onError = options.onError || (() => {});
    this.onSend = options.onSend || null;
    this.closed = false;
    this._lastNow = 0;
  }

  /** @param {number} [now] */
  connect(now = 0) {
    if (this.state !== TCP_STATE.CLOSED) throw new Error('tcp: connect() on a non-closed connection');
    this._lastNow = now;
    this.state = TCP_STATE.SYN_SENT;
    this.sndUna = u32(this.sndUna);
    this.sndNxt = u32(this.sndUna + 1);
    this._transmit({
      seq: this.sndUna,
      flags: TCP_FLAG.SYN,
      options: this._handshakeOptions(),
    }, now);
  }

  /**
   * Create the passive side after a SYN has arrived. The stack calls this
   * before handing the segment to `receive`.
   * @param {object} syn parsed SYN segment
   * @param {number} [now]
   */
  accept(syn, now = 0) {
    this._lastNow = now;
    this.remotePort = syn.srcPort;
    this.rcvNxt = u32(syn.seq + 1);
    this.sndUna = u32(this.sndUna);
    this.sndNxt = u32(this.sndUna + 1);
    if (syn.mss != null) this.mss = min(this.mss, syn.mss);
    if (syn.windowScale != null) this.remoteWindowScale = syn.windowScale;
    this.state = TCP_STATE.SYN_RECEIVED;
    this._transmit({
      seq: this.sndUna,
      ack: this.rcvNxt,
      flags: TCP_FLAG.SYN | TCP_FLAG.ACK,
      options: this._handshakeOptions(),
    }, now);
  }

  /** @returns {object} */
  _handshakeOptions() {
    const options = { mss: this.mss };
    if (this.windowScale > 0) options.windowScale = this.windowScale;
    return options;
  }

  /** @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} data */
  sendData(data) {
    const bytes = toBytes(data);
    if (this.state !== TCP_STATE.ESTABLISHED && this.state !== TCP_STATE.CLOSE_WAIT) {
      throw new Error(`tcp: cannot send in ${this.state}`);
    }
    this.outbound = concatBytes(this.outbound, bytes);
    this._flush(this._lastNow);
  }

  /**
   * Drain bytes delivered to the receive buffer and reopen the advertised
   * window. `onData` listeners normally use their argument directly.
   * @returns {Uint8Array}
   */
  read() {
    const data = this.receiveBuffer;
    this.receiveBuffer = new Uint8Array(0);
    this.rcvWnd = min(this.receiveWindow, this.rcvWnd + data.length);
    return data;
  }

  /** @param {number} [now] */
  close(now = 0) {
    this._lastNow = now;
    if (this.state === TCP_STATE.ESTABLISHED || this.state === TCP_STATE.CLOSE_WAIT) {
      // FIN must follow queued data; sending it now would overtake a large
      // response and make the peer see EOF before Content-Length is satisfied.
      this.finQueued = true;
      if (this.outbound.length === 0) this._sendFin(now);
    } else if (this.state === TCP_STATE.SYN_SENT || this.state === TCP_STATE.SYN_RECEIVED) {
      this._fail(new Error('tcp: closed during handshake'));
    }
  }

  /** @param {object} segment parsed segment @param {number} [now] */
  receive(segment, now = 0) {
    this._lastNow = now;
    if (this.closed) return;
    if (segment.rst) {
      if (segment.ackFlag && seqLt(this.sndUna, segment.ack)) {
        this._fail(new Error('tcp: reset by peer'));
      } else {
        this._closeNow();
      }
      return;
    }

    if (this.state === TCP_STATE.SYN_SENT) {
      if (segment.syn && segment.ackFlag && segment.ack === this.sndNxt) {
        this.sndUna = segment.ack;
        this.rcvNxt = u32(segment.seq + 1);
        if (segment.mss != null) this.mss = min(this.mss, segment.mss);
        if (segment.windowScale != null) this.remoteWindowScale = segment.windowScale;
        this.sndWnd = segment.window << this.remoteWindowScale;
        this.state = TCP_STATE.ESTABLISHED;
        this._sendAck(now);
        this.onConnect(this);
        this._flush(now);
      } else if (segment.syn) {
        this._sendAck(now);
      }
      return;
    }

    if (this.state === TCP_STATE.SYN_RECEIVED) {
      if (segment.ackFlag && segment.ack === this.sndNxt) {
        this.sndUna = segment.ack;
        this.state = TCP_STATE.ESTABLISHED;
        this.onConnect(this);
        this._flush(now);
      }
      if (segment.payload.length === 0) return;
    }

    if (this.state === TCP_STATE.LISTEN || this.state === TCP_STATE.CLOSED) return;

    if (segment.ackFlag && !seqLt(segment.ack, this.sndUna) && seqLeq(segment.ack, this.sndNxt)) {
      this._processAck(segment.ack, segment, now);
    }

    if (this.state === TCP_STATE.FIN_WAIT_1 && this.finSent && segment.ackFlag &&
      segment.ack === this.sndNxt) {
      this.state = TCP_STATE.FIN_WAIT_2;
    }
    if (this.state === TCP_STATE.CLOSING && this.finSent && segment.ackFlag &&
      segment.ack === this.sndNxt) {
      this.state = TCP_STATE.TIME_WAIT;
      this.timeWaitUntil = now + this.timeWait;
    }
    if (this.state === TCP_STATE.LAST_ACK && this.finSent && segment.ackFlag &&
      segment.ack === this.sndNxt) {
      this._closeNow();
      return;
    }

    if (segment.syn && !segment.ackFlag && this.state === TCP_STATE.SYN_RECEIVED) {
      this._sendAck(now);
      return;
    }

    const hasPayload = segment.payload.length > 0;
    const consumed = hasPayload || segment.fin || segment.syn;
    if (consumed && this.state !== TCP_STATE.TIME_WAIT) {
      this._receivePayload(segment, now);
    }

    if (segment.fin) {
      this._maybeAcceptFin(u32(segment.seq + segment.payload.length), now);
    }
  }

  /**
   * @param {number} finAt sequence number occupied by the FIN
   * @param {number} now
   */
  _maybeAcceptFin(finAt, now) {
    if (this.finReceived || finAt !== this.rcvNxt) {
      if (!this.finReceived) this.pendingFin = finAt;
      this._sendAck(now);
      return;
    }
    this.finReceived = true;
    this.pendingFin = null;
    this.rcvNxt = u32(this.rcvNxt + 1);
    this._sendAck(now);
    if (this.state === TCP_STATE.FIN_WAIT_1) {
      this.state = this.finSent ? TCP_STATE.CLOSING : TCP_STATE.TIME_WAIT;
      if (this.state === TCP_STATE.TIME_WAIT) this.timeWaitUntil = now + this.timeWait;
    } else if (this.state === TCP_STATE.FIN_WAIT_2) {
      this.state = TCP_STATE.TIME_WAIT;
      this.timeWaitUntil = now + this.timeWait;
    } else if (this.state === TCP_STATE.ESTABLISHED || this.state === TCP_STATE.SYN_RECEIVED) {
      this.state = TCP_STATE.CLOSE_WAIT;
    }
    this.onEnd(this);
  }

  /**
   * Drive retransmission and TIME_WAIT expiry.
   * @param {number} [now]
   */
  tick(now = 0) {
    this._lastNow = now;
    if (this.closed) return;
    if (this.state === TCP_STATE.TIME_WAIT) {
      if (now >= this.timeWaitUntil) this._closeNow();
      return;
    }
    if (this.unacked.length === 0) return;
    const segment = this.unacked[0];
    if (now - segment.sentAt < segment.rto) return;
    if (segment.retries >= this.maxRetries) {
      this._fail(new Error('tcp: retransmission limit reached'));
      return;
    }
    segment.retries++;
    segment.sentAt = now;
    segment.rttAt = null;
    segment.rto = min(segment.rto * 2, this.maxRto);
    this.rto = segment.rto;
    this._emit(segment.bytes, segment.meta);
    if (segment.flags & TCP_FLAG.SYN) {
      this.cwnd = this.mss;
    }
  }

  /** @param {string} path @returns {any} */
  _meta() {
    return {
      src: this.localAddress,
      dst: this.remoteAddress,
      srcPort: this.localPort,
      dstPort: this.remotePort,
    };
  }

  /** @param {number} now */
  _sendAck(now) {
    this._transmit({ seq: this.sndNxt, ack: this.rcvNxt, flags: TCP_FLAG.ACK }, now);
  }

  /** @param {number} now */
  _sendFin(now) {
    if (this.finSent) return;
    this.finSent = true;
    const seq = this.sndNxt;
    this.sndNxt = u32(this.sndNxt + 1);
    if (this.state === TCP_STATE.ESTABLISHED) this.state = TCP_STATE.FIN_WAIT_1;
    else if (this.state === TCP_STATE.CLOSE_WAIT) this.state = TCP_STATE.LAST_ACK;
    this._transmit({
      seq,
      ack: this.rcvNxt,
      flags: TCP_FLAG.FIN | TCP_FLAG.ACK,
    }, now);
  }

  /** @param {number} now */
  _flush(now) {
    while (this.outbound.length > 0 &&
      (this.state === TCP_STATE.ESTABLISHED || this.state === TCP_STATE.CLOSE_WAIT)) {
      const inFlight = seqDiff(this.sndNxt, this.sndUna);
      const window = min(this.sndWnd, this.cwnd);
      const available = window - inFlight;
      if (available <= 0) break;
      const take = min(min(this.outbound.length, this.mss), available);
      const chunk = this.outbound.slice(0, take);
      this.outbound = this.outbound.slice(take);
      const flags = TCP_FLAG.ACK | TCP_FLAG.PSH;
      const seq = this.sndNxt;
      this.sndNxt = u32(this.sndNxt + chunk.length);
      this._transmit({ seq, ack: this.rcvNxt, flags, payload: chunk }, now);
    }
    if (this.finQueued && !this.finSent && this.outbound.length === 0) {
      this._sendFin(now);
    }
  }

  /**
   * @param {object} segment
   * @param {number} now
   */
  _transmit(segment, now) {
    const bytes = buildTcpSegment({
      ...segment,
      srcPort: this.localPort,
      dstPort: this.remotePort,
      window: this._advertisedWindow(),
      src: this.localAddress,
      dst: this.remoteAddress,
    });
    const meta = this._meta();
    const record = {
      seq: u32(segment.seq),
      flags: segment.flags || 0,
      bytes,
      meta,
      sentAt: now,
      rto: this.rto,
      retries: 0,
      rttAt: now,
      length: (toBytes(segment.payload)).length + ((segment.flags & (TCP_FLAG.SYN | TCP_FLAG.FIN)) ? 1 : 0),
    };
    if (record.length > 0) this.unacked.push(record);
    this._emit(bytes, meta);
  }

  /** @returns {number} */
  _advertisedWindow() {
    const scaled = this.windowScale > 0 ? (this.rcvWnd >>> this.windowScale) : this.rcvWnd;
    return min(scaled, 0xffff);
  }

  /** @param {Uint8Array} bytes @param {object} meta */
  _emit(bytes, meta) {
    if (this.onSend) this.onSend(bytes, meta);
    this.send(bytes, meta);
  }

  /**
   * @param {number} ack
   * @param {object} segment
   * @param {number} now
   */
  _processAck(ack, segment, now) {
    const advanced = this.sndUna !== ack;
    while (this.unacked.length > 0 &&
      seqLeq(u32(this.unacked[0].seq + this.unacked[0].length), ack)) {
      const acked = this.unacked.shift();
      if (acked.rttAt != null) {
        const sample = now - acked.sentAt;
        this._updateRtt(sample);
      }
    }
    if (advanced) {
      this.sndUna = ack;
      this.sndWnd = segment.window << this.remoteWindowScale;
      this.dupAcks = 0;
      if (this.cwnd < this.ssthresh) {
        this.cwnd += this.mss;
      } else {
        this.cwnd += (this.mss * this.mss) / this.cwnd;
      }
      if (this.cwnd > 1 << 20) this.cwnd = 1 << 20;
      this._flush(now);
    } else if (segment.payload.length === 0 && segment.window === this.sndWnd) {
      this.dupAcks++;
      if (this.dupAcks === 3 && this.unacked.length > 0) {
        // Fast retransmit, then a Reno-style fast recovery.
        this.ssthresh = min(this.cwnd, this.ssthresh) / 2;
        this.cwnd = this.ssthresh + 3 * this.mss;
        const first = this.unacked[0];
        first.retries++;
        first.sentAt = now;
        first.rttAt = null;
        this._emit(first.bytes, first.meta);
      }
    }
    // Remove handshake bytes now acknowledged.
    if (this.sndUna === this.sndNxt && this.finSent && this.unacked.length === 0) {
      if (this.state === TCP_STATE.FIN_WAIT_1) this.state = TCP_STATE.FIN_WAIT_2;
    }
    if (this.state === TCP_STATE.SYN_RECEIVED && this.sndUna === this.sndNxt) {
      this.state = TCP_STATE.ESTABLISHED;
      this.onConnect(this);
    }
  }

  /** @param {number} sample */
  _updateRtt(sample) {
    if (this.srtt == null) {
      this.srtt = sample;
      this.rttvar = sample / 2;
    } else {
      this.rttvar = this.rttvar * 3 / 4 + (sample > this.srtt ? sample - this.srtt : this.srtt - sample) / 4;
      this.srtt = this.srtt * 7 / 8 + sample / 8;
    }
    this.rto = min(this.maxRto, this.srtt + 4 * this.rttvar);
    if (this.rto < 100) this.rto = 100;
  }

  /**
   * @param {object} segment
   * @param {number} now
   */
  _receivePayload(segment, now) {
    let seq = segment.seq;
    let payload = segment.payload;
    if (segment.fin) {
      // FIN is handled after payload delivery; it uses seq + payload.length.
    }
    const expected = this.rcvNxt;
    if (seqLt(seq, expected)) {
      const skip = seqDiff(expected, seq);
      if (skip >= payload.length) {
        this._sendAck(now);
        return;
      }
      payload = payload.subarray(skip);
      seq = expected;
    }
    if (seq !== expected) {
      this._storeOutOfOrder(seq, payload);
      this._sendAck(now);
      return;
    }
    if (payload.length) {
      this.receiveBuffer = concatBytes(this.receiveBuffer, payload);
      this.rcvNxt = u32(this.rcvNxt + payload.length);
      this.rcvWnd -= payload.length;
      if (this.rcvWnd < 0) this.rcvWnd = 0;
      this.onData(this, Uint8Array.from(payload));
    }
    this._drainOutOfOrder(now);
    this._sendAck(now);
  }

  /** @param {number} seq @param {Uint8Array} payload */
  _storeOutOfOrder(seq, payload) {
    if (payload.length === 0) return;
    if (this.receiveBuffer.length + payload.length > this.rcvMax) return;
    for (const entry of this.outOfOrder) {
      if (entry.seq === seq) return;
    }
    this.outOfOrder.push({ seq, payload: Uint8Array.from(payload) });
    this.outOfOrder.sort((a, b) => seqLt(a.seq, b.seq) ? -1 : 1);
  }

  /** @param {number} now */
  _drainOutOfOrder(now) {
    let progressed = true;
    while (progressed) {
      progressed = false;
      for (let i = 0; i < this.outOfOrder.length; i++) {
        const entry = this.outOfOrder[i];
        if (entry.seq === this.rcvNxt) {
          this.outOfOrder.splice(i, 1);
          this.receiveBuffer = concatBytes(this.receiveBuffer, entry.payload);
          this.rcvNxt = u32(this.rcvNxt + entry.payload.length);
          this.onData(this, Uint8Array.from(entry.payload));
          progressed = true;
          break;
        }
      }
    }
    if (this.pendingFin != null && this.pendingFin === this.rcvNxt) {
      this._maybeAcceptFin(this.pendingFin, now);
    }
  }

  /** @param {Error} error */
  _fail(error) {
    if (this.closed) return;
    this.closed = true;
    this.state = TCP_STATE.CLOSED;
    this.onError(error);
  }

  _closeNow() {
    if (this.closed) return;
    this.closed = true;
    this.state = TCP_STATE.CLOSED;
    this.onClose(this);
  }
}

/** @returns {number} */
function randomUint32() {
  const bytes = randomBytes(4);
  return ((bytes[0] << 24) | (bytes[1] << 16) | (bytes[2] << 8) | bytes[3]) >>> 0;
}

export { readUint, seqLt, seqLeq, seqDiff };
