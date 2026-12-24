/**
 * Owned browser session.
 *
 * A browser turns fetched bytes into a document, a canvas and a window. It has
 * no ambient loader and no event loop of its own: fetch is an injected owned
 * function, time comes from the injected clock, and every window shares the
 * same capability set. `window.open` calls this object, so documents, windows
 * and events are one connected graph instead of a chain the caller wires up.
 */

import { parseHtml } from '../html/parse.js';
import { capabilities } from '../platform/capabilities.js';
import { defaultFonts } from '../font/default.js';
import { githubRawUrl } from '../remote/github.js';
import { loadDocumentResources } from './resources.js';

/** @param {any} document */
function documentTitle(document) {
  const title = document && typeof document.querySelector === 'function'
    ? document.querySelector('title') : null;
  return title && title.textContent ? String(title.textContent).trim() : '';
}

export class Browser {
  /**
   * @param {{fetch?:function, Window?:any, fonts?:any, clock?:any,
   *          surface?:any}} [options]
   */
  constructor(options = {}) {
    this.fetch = typeof options.fetch === 'function'
      ? options.fetch : (capabilities().fetch || null);
    this.Window = options.Window || globalThis.Window || null;
    this.fonts = options.fonts || null;
    this.clock = options.clock || null;
    this.surface = options.surface || null;
    this.evaluate = options.evaluate !== undefined
      ? options.evaluate : (capabilities().evaluate || null);
    /** @type {any[]} */
    this.windows = [];
  }

  /**
   * Fetch a URL, parse its HTML and open a window on the result.
   * @param {string} url
   * @param {{fetch?:object, title?:string, width?:number, height?:number,
   *          opener?:any, surface?:any, document?:any, html?:string,
   *          now?:number, fonts?:any, evaluate?:Function}} [options]
   */
  async open(url, options = {}) {
    if (typeof this.fetch !== 'function') {
      throw new Error('browser.open: no owned fetch capability');
    }
    const WindowClass = options.Window || this.Window;
    if (typeof WindowClass !== 'function') {
      throw new Error('browser.open: no Window definition');
    }

    const requestedUrl = String(url);
    const resourceUrl = githubRawUrl(requestedUrl);
    let response = null;
    if (options.document === undefined && options.html === undefined) {
      const request = { ...(options.fetch || {}) };
      request.headers = {
        'user-agent': 'msr-browser',
        accept: 'text/html,application/xhtml+xml,text/plain;q=0.9,*/*;q=0.8',
        ...(request.headers || {}),
      };
      response = await this.fetch(resourceUrl, request);
      if (!response.ok) {
        throw new Error(
          `browser.open: ${response.status} ${response.statusText} for ${url}`,
        );
      }
    }

    const html = options.html !== undefined
      ? String(options.html) : response ? await response.text() : '';
    const document = options.document || parseHtml(html);
    document.url = resourceUrl;
    const fonts = options.fonts || this.fonts || defaultFonts();
    const loaded = typeof this.fetch === 'function'
      ? await loadDocumentResources(document, {
        fetch: this.fetch,
        baseUrl: resourceUrl,
        fonts,
      })
      : null;
    // Script execution is a capability, never an ambient evaluator. The
    // installer supplies the owned compiler/emulator path; a caller can pass a
    // different implementation or `null` to inspect resources without running
    // page code.
    const evaluate = options.evaluate !== undefined
      ? options.evaluate : this.evaluate;

    const win = new WindowClass({
      title: options.title || documentTitle(document) || 'msr',
      width: options.width,
      height: options.height,
      display: options.display,
      surface: options.surface || this.surface,
      document,
      html,
      relaxedCss: options.relaxedCss !== false,
      url: requestedUrl,
      baseUrl: resourceUrl,
      resources: loaded ? loaded.resources : null,
      documentResources: loaded,
      fonts,
      clock: options.clock || this.clock,
      browser: this,
      opener: options.opener || null,
      time: options.time ?? options.now,
    });
    this.windows.push(win);
    /** @type {Array<{url:string, stdout:string, stderr:string, status:number}>} */
    win.scriptResults = [];
    if (loaded && loaded.scripts.length && typeof evaluate === 'function') {
      const target = win.document.body || win.document.documentElement;
      const append = (text) => {
        if (!target) return;
        target.appendChild(win.document.createTextNode(String(text)));
      };
      for (let index = 0; index < loaded.scripts.length; index += 1) {
        const script = loaded.scripts[index];
        const result = await evaluate(script.text || '', {
          // The evaluator selects its front end by extension; keep resource
          // URLs in metadata, not in the compile path.
          path: `msr/page-script-${index}.ms`,
          services: {
            documentWrite: append,
            documentWriteln: (text) => append(`${text}\n`),
            windowOpen: (childUrl) => {
              // Window.open already records the pending navigation in
              // `win.opening`, so `settled()` waits for it without a second
              // registry here.
              win.open(String(childUrl));
              return 0;
            },
          },
        });
        win.scriptResults.push({
          url: script.url,
          stdout: result ? result.stdout || '' : '',
          stderr: result ? result.stderr || '' : '',
          status: result ? Number(result.status || 0) : 0,
        });
      }
    }
    return win;
  }

  /** Close every window opened through this session. */
  close() {
    for (const win of this.windows) {
      if (win && typeof win.close === 'function') win.close();
    }
    this.windows.length = 0;
    return this;
  }
}

/** @param {any} [options] */
export function createBrowser(options = {}) {
  return new Browser(options);
}
