/**
 * Document resource graph.
 *
 * A fetched HTML root is not the whole page. The DOM can reference style
 * sheets, SVG images and scripts; every one of those bytes goes through the
 * same injected owned `fetch` as the root document. Resolved URLs are derived
 * from the resource URL (the URL the bytes came from), so a GitHub page and a
 * raw file both resolve their own references correctly.
 *
 * There is no ambient loader or evaluator here. Script text is collected as
 * data for an owned evaluator; CSS is injected as a `<style>` node so the
 * existing cascade consumes it; SVG becomes a `Surface` that the renderer
 * composites as an atomic inline box.
 */

import { URL as OwnedURL } from '../platform/url-class.js';
import { utf8Decode, utf8Encode } from '../stdlib/bytes.js';
import { renderSvg } from '../svg/index.js';

/** @param {string} url @param {string} base */
function resolveUrl(url, base) {
  try {
    return new OwnedURL(String(url), base || undefined).href;
  } catch {
    return String(url);
  }
}

/** @param {any} element */
function relList(element) {
  const raw = element.getAttribute('rel') || '';
  return String(raw).toLowerCase().split(/\s+/).filter(Boolean);
}

/** @param {any} element */
function dimension(element, name) {
  const raw = element.getAttribute(name);
  if (raw === null || raw === undefined || raw === '') return null;
  const value = Number(raw);
  return Number.isFinite(value) && value > 0 ? value : null;
}

/**
 * Walk the DOM in tree order and describe every external or inline resource.
 * @param {any} document @param {string} baseUrl
 */
export function collectDocumentResources(document, baseUrl = '') {
  /** @type {Array<{kind:string, element:any, url:string, source:string|null}>} */
  const requests = [];
  const visit = (node) => {
    for (const child of node.childNodes ?? []) {
      if (child.nodeType !== 1) continue;
      const tag = child.localName;
      if (tag === 'link' && relList(child).includes('stylesheet')) {
        const href = child.getAttribute('href');
        if (href) requests.push({ kind: 'style', element: child,
          url: resolveUrl(href, baseUrl), source: null });
      } else if (tag === 'script') {
        const src = child.getAttribute('src');
        requests.push({ kind: 'script', element: child,
          url: src ? resolveUrl(src, baseUrl) : '',
          source: src ? null : String(child.textContent || '') });
      } else if (tag === 'img') {
        const src = child.getAttribute('src');
        if (src) requests.push({ kind: 'image', element: child,
          url: resolveUrl(src, baseUrl), source: null });
      } else if (tag === 'svg') {
        requests.push({ kind: 'image', element: child, url: '',
          source: String(child.outerHTML || '') });
      }
      visit(child);
    }
  };
  visit(document);
  return requests;
}

/**
 * Fetch and prepare every resource referenced by a document.
 *
 * @param {any} document
 * @param {{fetch:Function, baseUrl?:string, fonts?:any}} options
 */
export async function loadDocumentResources(document, options = {}) {
  const fetch = options.fetch;
  if (typeof fetch !== 'function') {
    throw new TypeError('loadDocumentResources requires an owned fetch function');
  }
  const baseUrl = String(options.baseUrl || document.url || '');
  /** @type {Map<any, any>} */
  const resources = new Map();
  /** @type {Array<{kind:string, url:string, status:number, bytes:number}>} */
  const records = [];
  /** @type {Array<{url:string, text:string, element:any}>} */
  const scripts = [];
  /** @type {string[]} */
  const sheets = [];

  for (const request of collectDocumentResources(document, baseUrl)) {
    try {
      if (request.kind === 'image' && request.source !== null) {
        const surface = renderSvg(request.source, {
          fonts: options.fonts,
          width: dimension(request.element, 'width') ?? undefined,
          height: dimension(request.element, 'height') ?? undefined,
        });
        resources.set(request.element, { kind: 'svg', surface, source: request.source });
        records.push({ kind: 'svg', url: '', status: 200, bytes: request.source.length });
        continue;
      }
      if (request.kind === 'script' && request.source !== null) {
        scripts.push({ url: '', text: request.source, element: request.element });
        records.push({ kind: 'script', url: '', status: 200,
          bytes: utf8Encode(request.source).length });
        continue;
      }

      const response = await fetch(request.url, {
        headers: { accept: request.kind === 'style' ? 'text/css,*/*;q=0.1'
          : request.kind === 'image' ? 'image/svg+xml,image/*;q=0.8,*/*;q=0.1'
            : '*/*' },
      });
      const text = typeof response.text === 'function'
        ? await response.text()
        : utf8Decode(new Uint8Array(await response.arrayBuffer()));
      records.push({ kind: request.kind, url: request.url,
        status: Number(response.status ?? response.statusCode ?? 0),
        bytes: utf8Encode(text).length });

      if (request.kind === 'style') {
        const style = document.createElement('style');
        style.textContent = text;
        (document.head || document.documentElement).appendChild(style);
        sheets.push(text);
      } else if (request.kind === 'image') {
        const surface = renderSvg(text, {
          fonts: options.fonts,
          width: dimension(request.element, 'width') ?? undefined,
          height: dimension(request.element, 'height') ?? undefined,
        });
        resources.set(request.element, { kind: 'svg', surface, source: text });
      } else if (request.kind === 'script') {
        scripts.push({ url: request.url, text, element: request.element });
      }
    } catch (error) {
      // A page must survive a broken stylesheet, image or script. Resource
      // failures are reported in `records` instead of aborting navigation.
      records.push({ kind: request.kind, url: request.url || '', status: 0,
        bytes: 0, error: error && error.message ? error.message : String(error) });
    }
  }

  // Scripts are returned as data: the browser executes them after the window
  // exists, with an owned evaluator and the Window/Document service objects.
  return { resources, records, sheets, scripts };
}
