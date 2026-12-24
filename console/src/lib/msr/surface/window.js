/**
 * Window, canvas and event loop over the owned surface capability.
 *
 * `globalThis.surface` is the byte-moving edge compiled into the product; if a
 * runtime has no display, an in-memory surface keeps the same contract. A
 * Window owns one Canvas (straight RGBA, the same rasterizer the SVG/HTML paths
 * use) and copies it into the compositor buffer on `present()`. Input events
 * are turned into owned `CustomEvent`s and dispatched through the DOM, so a
 * document, its canvas and its listeners are one connected graph.
 */

import { URL as OwnedURL } from '../platform/url-class.js';
import { EventTarget, CustomEvent } from '../html/events.js';
import { parseHtml } from '../html/parse.js';
import { capabilities } from '../platform/capabilities.js';
import { Canvas } from './canvas.js';
import { Surface } from '../svg/index.js';
import { defaultFonts } from '../font/default.js';
import {
  Painter,
  activateControl,
  layoutDocument,
} from '../render/index.js';

const EVENT_NONE = 0;
const EVENT_CLOSE = 1;
const EVENT_CONFIGURE = 2;
const EVENT_KEY = 3;
const EVENT_POINTER = 4;

const EVENT_NAMES = {
  [EVENT_CLOSE]: 'close',
  [EVENT_CONFIGURE]: 'configure',
  [EVENT_KEY]: 'key',
  [EVENT_POINTER]: 'pointer',
};

/** A surface that keeps frames and input in memory when no display is wired. */
function memorySurface() {
  /** @type {Map<number, any>} */
  const handles = new Map();
  let next = 1;
  return {
    create(_display, _title, width, height) {
      const handle = next++;
      handles.set(handle, { width, height, events: [], frames: [] });
      return handle;
    },
    width(handle) { return handles.get(handle)?.width || 0; },
    height(handle) { return handles.get(handle)?.height || 0; },
    present(handle, data) {
      const record = handles.get(handle);
      if (!record) return -1;
      record.frames.push(data.slice());
      return 0;
    },
    waitFrame() { return 1; },
    poll(handle) {
      const record = handles.get(handle);
      return record && record.events.length ? record.events.shift() : null;
    },
    post(handle, event) {
      const record = handles.get(handle);
      if (record) record.events.push(event);
      return Boolean(record);
    },
    close(handle) { handles.delete(handle); },
    error() { return 'memory surface'; },
  };
}

/** @param {any} [options] */
function bridge(options = {}) {
  if (options.surface && typeof options.surface.create === 'function') return options.surface;
  const native = capabilities().surface || globalThis.surface;
  if (native && typeof native.create === 'function') return native;
  return memorySurface();
}

/** @param {string} href @param {string} base */
function absoluteUrl(href, base) {
  try {
    return new OwnedURL(href, base || undefined).href;
  } catch {
    return href;
  }
}

/** @param {any} box @param {number} x @param {number} y */
function inBox(box, x, y) {
  return box && x >= box.x && y >= box.y &&
    x <= box.x + box.width && y <= box.y + box.height;
}

/** @param {any} node @param {string} tag */
function ancestor(node, tag) {
  for (let current = node; current; current = current.parentNode) {
    if (current.localName === tag) return current;
  }
  return null;
}

export class Window extends EventTarget {
  /**
   * @param {{title?:string, width?:number, height?:number, display?:string|null,
   *          samples?:number, surface?:any, document?:any, html?:string,
   *          url?:string, baseUrl?:string, fonts?:any, clock?:any, browser?:any,
   *          opener?:any, time?:number}} [options]
   */
  constructor(options = {}) {
    super();
    const width = Math.round(Number(options.width ?? 960));
    const height = Math.round(Number(options.height ?? 640));
    this.native = bridge(options);
    this.handle = this.native.create(
      options.display ?? null,
      String(options.title ?? 'msr'),
      width,
      height,
    );
    if (!this.handle) {
      throw new Error(`window: ${this.native.error()}`);
    }
    this.width = this.native.width(this.handle) || width;
    this.height = this.native.height(this.handle) || height;

    this.canvas = new Canvas(this.width, this.height, { samples: options.samples ?? 1 });
    this.surface = this.canvas.surface;
    this.fonts = options.fonts || defaultFonts();
    this.layout = null;
    this.document = options.document || null;
    this.relaxedCss = options.relaxedCss === true;
    this.html = options.html || '';
    this.resources = options.resources || new Map();
    this.documentResources = options.documentResources || null;
    this.url = options.url || '';
    this.baseUrl = String(options.baseUrl || this.url || '');
    this.browser = options.browser || capabilities().browser || globalThis.browser || null;
    this.opener = options.opener || null;
    this.clock = options.clock || null;
    this.time = Number(options.time ??
      (this.clock && typeof this.clock.read === 'function' ? this.clock.read() : 0));
    this.frame = 0;
    this.closed = false;
    this.loaded = false;
    this.lastFrame = 0;
    /** @type {Promise<any>[]} */
    this.opening = [];

    if (this.document) this.render();
  }

  /** Direct word view of the canvas bytes, kept for frame-loop callers. */
  get pixels() {
    return new Uint32Array(
      this.canvas.data.buffer,
      this.canvas.data.byteOffset,
      this.canvas.data.byteLength / 4,
    );
  }

  /** @param {Uint32Array|Uint8Array} value */
  set pixels(value) {
    this.canvas.data.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  }

  /** Copy the canvas into the compositor buffer and attach it. */
  present() {
    if (this.closed) return false;
    if (this.native.present(this.handle, this.canvas.data) < 0) {
      this.closed = true;
      return false;
    }
    this.frame += 1;
    return true;
  }

  /**
   * Wait for the compositor to finish the frame just presented.
   * @param {number} [timeoutMs]
   */
  waitFrame(timeoutMs = 1000) {
    if (this.closed) return false;
    const ready = this.native.waitFrame(this.handle, timeoutMs);
    if (ready < 0) this.closed = true;
    return ready > 0;
  }

  /** Present and block until the display is ready for the next frame. */
  paint() {
    if (!this.present()) return false;
    return this.waitFrame();
  }

  /** Lay out the current document and paint it into the owned canvas. */
  render(options = {}) {
    if (!this.document) return false;
    const { box, tools } = layoutDocument(this.document.documentElement || this.document, {
      width: this.width,
      height: this.height,
      fonts: options.fonts || this.fonts,
      sheets: options.sheets || [],
      resources: options.resources || this.resources,
      relaxedCss: options.relaxedCss ?? this.relaxedCss,
    });
    const surface = new Surface(this.width, this.height, {
      background: options.background ?? '#ffffff',
      samples: this.canvas.surface.samples,
    });
    new Painter(surface, {
      measure: tools.measure,
      resources: tools.resources,
    }).paint(box);
    this.canvas.adopt(surface);
    this.layout = box;
    if (!this.loaded) {
      this.loaded = true;
      this.dispatchEvent(new CustomEvent('load', {
        detail: { url: this.url, window: this },
        timeStamp: this.time,
      }));
    }
    return true;
  }

  /** Replace the document with parsed HTML and paint it. */
  setDocument(html, options = {}) {
    this.html = String(html);
    this.document = parseHtml(this.html);
    if (options.url) {
      this.url = String(options.url);
      this.baseUrl = String(options.baseUrl || options.url);
    }
    if (options.title) this.document.title = String(options.title);
    this.loaded = false;
    this.render(options);
    return this.document;
  }

  /** Fetch bytes over the owned stack and navigate to the parsed document. */
  async navigate(url, options = {}) {
    const fetch = options.fetch ||
      (this.browser && this.browser.fetch) || capabilities().fetch;
    if (typeof fetch !== 'function') {
      throw new Error('window.navigate: no owned fetch capability');
    }
    const response = await fetch(String(url), options.fetchOptions || {});
    if (!response.ok) {
      throw new Error(`window.navigate: ${response.status} ${response.statusText} for ${url}`);
    }
    return this.setDocument(await response.text(), { ...options, url: String(url) });
  }

  /** Wait until every window opened from this one has finished loading. */
  async settled() {
    while (this.opening.length > 0) {
      await Promise.all(this.opening.splice(0));
    }
    return this;
  }

  /** Open another window through the shared browser session. */
  async open(url, options = {}) {
    const browser = options.browser || this.browser ||
      capabilities().browser || globalThis.browser;
    if (!browser || typeof browser.open !== 'function') {
      throw new Error('window.open: no browser session');
    }
    // `window.open('next.html')` resolves against the fetched document's base
    // URL, not the requested GitHub page URL.
    const resolved = absoluteUrl(String(url), this.baseUrl);
    const pending = browser.open(resolved, {
      ...options,
      opener: options.opener || this,
      browser,
    });
    if (pending && typeof pending.then === 'function') this.opening.push(pending);
    const child = await pending;
    this.dispatchEvent(new CustomEvent('open', {
      detail: { url: String(url), window: child },
      timeStamp: this.time,
    }));
    return child;
  }

  /** Deepest laid-out element under a viewport point. */
  hitTest(x, y) {
    if (!this.layout) return null;
    let best = null;
    let bestDepth = -1;
    /** @param {any} box @param {number} depth */
    const visit = (box, depth) => {
      if (!box) return;
      if (box.element && inBox(box, x, y) && depth > bestDepth) {
        best = box.element;
        bestDepth = depth;
      }
      for (const line of box.lines || []) {
        for (const item of line.items || []) {
          const target = item.box || line;
          const ix = item.box ? item.box.x : (line.baseX + item.x);
          const iy = item.box ? item.box.y : line.y;
          const iw = item.box ? item.box.width : item.width;
          const ih = item.box ? item.box.height : line.height;
          const element = item.element && item.element.nodeType === 3
            ? item.element.parentNode : item.element;
          if (element && x >= ix && y >= iy && x <= ix + iw && y <= iy + ih &&
              depth + 1 > bestDepth) {
            best = element;
            bestDepth = depth + 1;
          }
          if (!target) continue;
        }
      }
      for (const child of box.blocks || []) visit(child, depth + 1);
    };
    visit(this.layout, 0);
    return best;
  }

  /** Turn one native input record into owned DOM events. */
  dispatchNative(event) {
    const name = EVENT_NAMES[event.type] || 'event';
    const detail = { ...event, timeStamp: this.time };
    const domEvent = new CustomEvent(name, {
      bubbles: true,
      cancelable: name === 'close',
      detail,
      timeStamp: this.time,
    });
    const target = name === 'pointer'
      ? (this.hitTest(event.x, event.y) || this.document || this)
      : (this.document || this);
    target.dispatchEvent(domEvent);

    if (name === 'pointer' && event.button === 0 && target.dispatchEvent) {
      const click = new CustomEvent('click', {
        bubbles: true,
        cancelable: true,
        detail,
        timeStamp: this.time,
      });
      target.dispatchEvent(click);
      if (!click.defaultPrevented && activateControl(target)) this.render();
      const link = ancestor(target, 'a');
      const href = link && link.getAttribute && link.getAttribute('href');
      if (!click.defaultPrevented && href && this.browser) {
        const pending = this.browser.open(absoluteUrl(href, this.baseUrl), { opener: this });
        if (pending && typeof pending.then === 'function') this.opening.push(pending);
      }
    }
    return domEvent;
  }

  /** Inject one native input record without a display. */
  inject(event) {
    if (this.closed) return null;
    if (event.type === EVENT_CLOSE) this.closed = true;
    return this.dispatchNative(event);
  }

  /** Drain one pending input event and dispatch it through the DOM. */
  poll() {
    if (this.closed) return null;
    const event = this.native.poll(this.handle);
    if (!event) return null;
    if (event.type === EVENT_CLOSE) this.closed = true;
    this.dispatchNative(event);
    return event;
  }

  close() {
    if (this.handle === null) return;
    const handle = this.handle;
    this.dispatchEvent(new CustomEvent('close', {
      detail: { window: this },
      timeStamp: this.time,
    }));
    this.handle = null;
    this.closed = true;
    this.native.close(handle);
  }
}

export { EVENT_NONE, EVENT_CLOSE, EVENT_CONFIGURE, EVENT_KEY, EVENT_POINTER };
