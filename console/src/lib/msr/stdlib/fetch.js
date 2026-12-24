/**
 * `fetch` on the owned network primitives.
 *
 * There is no ambient request API here. A caller supplies a `NetStack`, an
 * optional resolver and an explicit clock. Names resolve through the owned
 * resolver, TCP connects through `NetStack`, TLS is started by our TLS
 * implementation with `clock.read()`, and the HTTP exchange is parsed by the
 * owned HTTP client. Byte-moving devices are pumped by this module, so every
 * protocol sees the same advanced time and the same bytes.
 *
 * WebSocket is deliberately absent: it is a server relationship, not part of a
 * document fetch.
 */

import { URL as OwnedURL } from '../platform/url-class.js';
import { fetchHttp, parseHttpUrl } from './http-client.js';
import { EventEmitter, connectTcp } from './socket.js';
import { connectTls } from './tls.js';
import { DnsResolver } from './dns.js';
import { parseAddress } from './ip.js';
import { createClock } from '../runtime/clock.js';

/** @param {string} hostname @returns {Uint8Array|null} */
function ipAddress(hostname) {
  const text = String(hostname || '').replace(/^\[|\]$/g, '');
  try {
    const bytes = parseAddress(text);
    return bytes && bytes.length ? bytes : null;
  } catch {
    return null;
  }
}

/**
 * Put a deterministic queue between a TCP byte stream and TLS.
 *
 * A stack can deliver a segment while a TLS record is still being written.
 * The TLS state machine is sequential, so queued delivery keeps one record at
 * a time without a timer or an external event loop.
 *
 * @param {object} socket
 */
function queuedSocket(socket) {
  const events = new EventEmitter();
  const later = (fn) => { Promise.resolve().then(fn); };
  socket.on('data', (bytes) => later(() => events.emit('data', bytes)));
  socket.on('end', () => later(() => events.emit('end')));
  socket.on('close', (hadError) => later(() => events.emit('close', hadError)));
  socket.on('error', (error) => later(() => events.emit('error', error)));
  events.write = (bytes) => {
    later(() => socket.write(bytes));
    return true;
  };
  events.end = () => later(() => socket.end());
  events.close = () => socket.close();
  events.remoteAddress = socket.remoteAddress;
  events.remotePort = socket.remotePort;
  events.localAddress = socket.localAddress;
  events.localPort = socket.localPort;
  return events;
}

/**
 * DNS over the supplied stack. Every query gets its own UDP port, so several
 * fetches can resolve at once without a socket object leaking into the API.
 *
 * @param {object} stack @param {object} [options]
 */
export function createStackDns(stack, options = {}) {
  if (!stack || typeof stack.bindUdp !== 'function' ||
      typeof stack.sendUdp !== 'function') {
    throw new TypeError('createStackDns requires a NetStack');
  }
  let nextPort = options.localPort == null ? 40000 : Number(options.localPort);
  return new DnsResolver({
    ...options,
    transport(query, context) {
      let port = nextPort++;
      if (port > 65535) {
        nextPort = options.localPort == null ? 40000 : Number(options.localPort);
        port = nextPort++;
      }
      return new Promise((resolve, reject) => {
        /** @type {any} */
        let binding = null;
        try {
          binding = stack.bindUdp(port, (payload) => {
            if (binding) binding.close();
            resolve(payload);
          });
          const server = typeof context.server === 'string'
            ? context.server : context.server.address;
          stack.sendUdp(server, context.port, query, { srcPort: port });
        } catch (error) {
          if (binding) binding.close();
          reject(error);
        }
      });
    },
  });
}

/**
 * Attach a byte-moving device to a stack. The device exposes `read()` and
 * `write(frame)`; it has no protocol knowledge. Pumping is explicit so one
 * clock advance drives the stack and every connection in it.
 *
 * @param {object} stack @param {any} device @param {object} [options]
 */
export function attachDevice(stack, device, options = {}) {
  const name = options.name || 'eth0';
  const clock = options.clock || createClock(options.now || 0);
  if (!stack || typeof stack.addInterface !== 'function') {
    throw new TypeError('attachDevice requires a NetStack');
  }
  const iface = stack.addInterface({
    name,
    mac: options.mac || '02:00:00:00:00:01',
    addresses: options.addresses || ['10.0.0.2/24'],
    send: (frame) => device.write(frame),
  });
  if (options.gateway) {
    stack.addRoute({ destination: '0.0.0.0/0', gateway: options.gateway, iface: name });
  } else {
    stack.addRoute({ destination: '0.0.0.0/0', iface: name });
  }
  return {
    iface,
    clock,
    stack,
    pump() {
      let count = 0;
      for (;;) {
        const frame = device.read();
        if (!frame || frame.length === 0) break;
        stack.receiveFrame(name, frame, clock.read());
        count += 1;
      }
      stack.tick(clock.read());
      return count;
    },
    advance(deltaMs) {
      clock.advance(deltaMs);
      stack.tick(clock.read());
      return this.pump();
    },
  };
}

/**
 * Build an owned fetch function.
 *
 * @param {{
 *   stack?: object,
 *   device?: any,
 *   dns?: object,
 *   clock?: object,
 *   pump?: function,
 *   tcp?: function,
 *   tls?: function,
 *   http?: function,
 *   stepMs?: number,
 *   maxPumpSteps?: number,
 *   redirectLimit?: number,
 *   dnsOptions?: object,
 *   deviceOptions?: object,
 *   tlsOptions?: object,
 * }} [options]
 */
export function createFetch(options = {}) {
  const stack = options.stack || null;
  const clock = options.clock || createClock(0);
  if (options.device && !stack) throw new Error('fetch: a device needs a NetStack');
  const attached = options.device
    ? attachDevice(stack, options.device, {
      clock,
      ...(options.deviceOptions || {}),
    })
    : null;
  const dns = options.dns || (stack ? createStackDns(stack, options.dnsOptions) : null);
  const tcpConnect = options.tcp || connectTcp;
  const tlsConnect = options.tls || connectTls;
  // There is no ambient trust store in the tree. A caller that supplies `ca`
  // can turn verification back on; otherwise the owned transport still works
  // and the decision is explicit data in `tlsOptions`.
  const tlsDefaults = { rejectUnauthorized: false, ...(options.tlsOptions || {}) };
  const httpFetch = options.http || fetchHttp;
  const stepMs = Number(options.stepMs ?? 1);
  const maxSteps = Number(options.maxPumpSteps ?? 200000);
  const redirectLimit = Number(options.redirectLimit ?? 5);
  const readClock = () => (typeof clock.read === 'function' ? clock.read() : Number(clock));

  /** Advance time and bytes while a protocol waits for a response. */
  function createStepper(init) {
    const pump = init.pump || options.pump || (attached ? attached.pump : null);
    return () => {
      if (attached && !pump) {
        attached.advance(stepMs);
        return;
      }
      if (typeof clock.advance === 'function') clock.advance(stepMs);
      if (typeof pump === 'function') pump();
      if (stack && typeof stack.tick === 'function') stack.tick(readClock());
    };
  }

  /** @param {() => any} work @param {() => void} step @param {string} [label] */
  async function driven(work, step, label) {
    if (!step) return work();
    let active = true;
    let steps = 0;
    const limiter = (async () => {
      while (active) {
        step();
        steps += 1;
        if (steps > maxSteps) {
          throw new Error(`fetch: pump step limit reached${label ? ` (${label})` : ''}`);
        }
        await Promise.resolve();
      }
    })();
    try {
      return await Promise.race([Promise.resolve().then(work), limiter]);
    } finally {
      active = false;
      await limiter.catch(() => {});
    }
  }

  /** @param {any} parsed @param {object} init */
  async function addressFor(parsed, init) {
    const direct = ipAddress(parsed.hostname);
    if (direct) return direct;
    if (!dns || typeof dns.resolve !== 'function') {
      throw new Error(`fetch: no DNS resolver for ${parsed.hostname}`);
    }
    const family = parsed.hostname.includes(':') ? 6 : 4;
    const records = await dns.resolve(parsed.hostname, family === 6 ? 'AAAA' : 'A', {
      family,
      ...(init.dns || {}),
    });
    const first = records && records[0];
    if (!first) throw new Error(`fetch: no address for ${parsed.hostname}`);
    const bytes = ipAddress(first);
    if (!bytes) throw new Error(`fetch: resolver returned an invalid address for ${parsed.hostname}`);
    return bytes;
  }

  /** @param {any} parsed @param {object} init @param {() => void} step */
  async function connect(parsed, init, step) {
    if (!stack) throw new Error('fetch: a NetStack is required');
    const address = await driven(() => addressFor(parsed, init), step, 'dns');
    stack.tick(readClock());
    const socket = tcpConnect(stack, {
      dst: address,
      dstPort: parsed.port,
      srcPort: init.srcPort,
      source: init.source,
      iface: init.iface,
      options: init.connection || {},
    });
    if (!parsed.secure) return socket;
    return driven(() => tlsConnect({
      socket: queuedSocket(socket),
      servername: parsed.hostname.replace(/^\[|\]$/g, ''),
      alpnProtocols: ['http/1.1'],
      now: readClock(),
      ...tlsDefaults,
      ...(init.tls || {}),
    }), step, 'tls');
  }

  /** @param {string} base @param {string} location */
  function absoluteLocation(base, location) {
    try {
      return new OwnedURL(location, base).href;
    } catch {
      return location;
    }
  }

  /** @param {any} response @param {string} name */
  function responseHeader(response, name) {
    if (response && typeof response.getHeader === 'function') {
      return response.getHeader(name);
    }
    const headers = response && response.headers ? response.headers : {};
    return headers[String(name).toLowerCase()];
  }

  /**
   * @param {string} url @param {object} init @param {number} depth
   * @param {() => void} step
   */
  async function fetchOnce(url, init, depth, step) {
    const parsed = parseHttpUrl(url);
    const socket = init.socket || await connect(parsed, init, step);
    const response = await driven(() => httpFetch({
      ...init,
      url,
      socket,
      headers: { ...(init.headers || {}) },
    }), step, 'headers');
    response.url = url;
    response.status = response.statusCode;
    response.statusText = response.statusMessage;
    // Keep driving the stack until the body is complete. A large response does
    // not fit in the bytes that arrived with the headers, so stopping the
    // stepper here would leave `text()`/`bytes()` waiting forever.
    if (step) await driven(() => response.bytes(), step, 'body');

    const status = Number(response.statusCode);
    const location = responseHeader(response, 'location');
    const canRedirect = status >= 300 && status < 400 && status !== 304 && location;
    if (canRedirect && init.redirect !== 'manual' && depth < redirectLimit) {
      await response.bytes().catch(() => {});
      const nextInit = { ...init };
      delete nextInit.socket;
      if (status === 303 || ((status === 301 || status === 302) && init.method === 'POST')) {
        nextInit.method = 'GET';
        delete nextInit.body;
      }
      const final = await fetchOnce(absoluteLocation(url, String(location)), nextInit, depth + 1, step);
      final.redirected = true;
      return final;
    }

    response.redirected = depth > 0;
    return response;
  }

  /** @param {string|any} input @param {object} [init] */
  async function fetch(input, init = {}) {
    const url = typeof input === 'string' ? input
      : (input && typeof input.url === 'string' ? input.url : String(input));
    return fetchOnce(url, init, 0, createStepper(init));
  }

  fetch.stack = stack;
  fetch.clock = clock;
  fetch.dns = dns;
  fetch.device = attached;
  return fetch;
}
