/**
 * CardDAV client (RFC 6352) over the owned HTTP client.
 *
 * The client is transport-neutral: it calls `options.request({url, method,
 * headers, body})` and expects `{statusCode, headers, text}`. The default
 * adapter uses `requestHttp()` and therefore needs a `connect` function, just
 * like the rest of `lib/stdlib/`.
 *
 * ```js
 * const dav = new CardDavClient({ baseUrl, auth: { username, password }, connect });
 * const [book] = await dav.listAddressBooks();
 * const contacts = await dav.listContacts(book.href);
 * await dav.putContact(`${book.href}jane.vcf`, card, { etag: contacts[0].etag });
 * ```
 *
 * WebDAV methods are sent verbatim (PROPFIND/REPORT), `Depth` is set per call,
 * and multistatus parsing keeps every propstat so a 404 prop is distinguishable
 * from a missing one. `sync-collection` delta reporting is supported.
 */

import { base64Encode, utf8Encode } from '../stdlib/bytes.js';
import { requestHttp } from '../stdlib/http-client.js';
import { namespacedAttribute, parseXml, textContent } from '../stdlib/xml.js';
import { VCard, parseVCards } from './vcard.js';

export class CardDavError extends Error {
  /** @param {string} message @param {{statusCode?: number, href?: string, body?: string}} [info] */
  constructor(message, info = {}) {
    super(info.href ? `${message} (${info.href})` : message);
    this.name = 'CardDavError';
    this.statusCode = info.statusCode;
    this.href = info.href;
    this.body = info.body;
  }
}

export const DAV_NS = 'DAV:';
export const CARDDAV_NS = 'urn:ietf:params:xml:ns:carddav';
export const CALENDARSERVER_NS = 'http://calendarserver.org/ns/';
export const APPLE_NS = 'http://apple.com/ns/ical/';

const PREFIXES = Object.freeze({
  d: DAV_NS,
  card: CARDDAV_NS,
  cs: CALENDARSERVER_NS,
  a: APPLE_NS,
});

/** @param {string} text @returns {string} */
export function escapeXml(text) {
  return String(text)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Resolve an href against a base URL without a URL parser.
 * @param {string} base
 * @param {string} href
 * @returns {string}
 */
export function resolveUrl(base, href) {
  const target = String(href);
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(target)) return target;
  const match = /^(https?:\/\/[^/?#]+)([^?#]*)/i.exec(String(base));
  if (!match) throw new CardDavError(`invalid base URL "${base}"`);
  const origin = match[1];
  const basePath = match[2] || '/';
  const path = target.startsWith('/')
    ? target
    : `${basePath.slice(0, basePath.lastIndexOf('/') + 1)}${target}`;
  const parts = [];
  for (const segment of path.split('/')) {
    if (segment === '' || segment === '.') continue;
    if (segment === '..') parts.pop();
    else parts.push(segment);
  }
  return `${origin}/${parts.join('/')}${path.endsWith('/') ? '/' : ''}`;
}

/** @param {string} name @returns {{ns: string|null, local: string}} */
function splitPropName(name) {
  const text = String(name);
  const braced = /^\{([^}]*)\}(.+)$/.exec(text);
  if (braced) return { ns: braced[1], local: braced[2] };
  const colon = text.indexOf(':');
  if (colon !== -1) {
    const prefix = text.slice(0, colon);
    const ns = PREFIXES[prefix];
    if (!ns) throw new CardDavError(`unknown XML prefix "${prefix}"`);
    return { ns, local: text.slice(colon + 1) };
  }
  return { ns: DAV_NS, local: text };
}

/** @param {Array<{ns: string|null, local: string}>} props */
function propElements(props) {
  return props.map(({ ns, local }) => {
    if (ns === DAV_NS) return `<d:${local}/>`;
    if (ns === CARDDAV_NS) return `<card:${local}/>`;
    if (ns === CALENDARSERVER_NS) return `<cs:${local}/>`;
    if (ns === APPLE_NS) return `<a:${local}/>`;
    throw new CardDavError(`cannot serialize property namespace "${ns}"`);
  }).join('');
}

const XML_HEADER = '<?xml version="1.0" encoding="utf-8"?>';

/**
 * @typedef {Object} DavProperty
 * @property {string|null} ns
 * @property {string} local
 * @property {string} text
 * @property {Array<{ns: string|null, local: string}>} elements
 */

/**
 * @typedef {Object} DavResource
 * @property {string} href
 * @property {number|null} status
 * @property {DavProperty[]} properties
 * @property {Array<{status: number|null, properties: DavProperty[]}>} propstats
 */

/** @param {DavResource} resource @param {string} name @returns {any} */
export function davProperty(resource, name) {
  const { ns, local } = splitPropName(name);
  for (const property of resource.properties) {
    if (property.local !== local) continue;
    if (ns !== null && property.ns !== ns) continue;
    return property.elements.length ? property.elements : property.text;
  }
  return undefined;
}

/**
 * Parse a `DAV:multistatus` body.
 *
 * @param {string} xml
 * @returns {{resources: DavResource[], syncToken: string|null}}
 */
export function parseDavMultiStatus(xml) {
  let document;
  try {
    document = parseXml(xml);
  } catch (error) {
    throw new CardDavError(`invalid multistatus XML: ${error.message}`);
  }
  const root = document.children.find((node) => node.type === 'element');
  if (!root || root.localName !== 'multistatus') {
    throw new CardDavError('response is not a DAV multistatus');
  }
  const syncTokenNode = root.children.find(
    (node) => node.type === 'element' && node.localName === 'sync-token',
  );
  const resources = [];
  for (const response of root.children) {
    if (response.type !== 'element' || response.localName !== 'response') continue;
    const hrefNode = response.children.find(
      (node) => node.type === 'element' && node.localName === 'href',
    );
    const href = hrefNode ? textContent(hrefNode).trim() : '';
    const statusNode = response.children.find(
      (node) => node.type === 'element' && node.localName === 'status',
    );
    const status = statusNode ? statusCode(textContent(statusNode)) : null;
    const propstats = [];
    for (const propstat of response.children) {
      if (propstat.type !== 'element' || propstat.localName !== 'propstat') continue;
      const statusText = propstat.children.find(
        (node) => node.type === 'element' && node.localName === 'status',
      );
      const propNode = propstat.children.find(
        (node) => node.type === 'element' && node.localName === 'prop',
      );
      const properties = [];
      for (const property of propNode ? propNode.children : []) {
        if (property.type !== 'element') continue;
        properties.push({
          ns: property.ns ?? null,
          local: property.localName,
          text: textContent(property),
          elements: (property.children || [])
            .filter((child) => child.type === 'element')
            .map((child) => ({ ns: child.ns ?? null, local: child.localName })),
        });
      }
      propstats.push({ status: statusText ? statusCode(textContent(statusText)) : null, properties });
    }
    resources.push({
      href,
      status,
      propstats,
      properties: propstats.flatMap((entry) => entry.properties),
    });
  }
  return {
    resources,
    syncToken: syncTokenNode ? textContent(syncTokenNode).trim() : null,
  };
}

/** @param {string} text @returns {number|null} */
function statusCode(text) {
  const match = /(\d{3})/.exec(String(text));
  return match ? Number(match[1]) : null;
}

/** @param {object} headers @param {string} name @returns {string|undefined} */
function headerValue(headers, name) {
  const want = name.toLowerCase();
  for (const key of Object.keys(headers || {})) {
    if (key.toLowerCase() === want) return String(headers[key]);
  }
  return undefined;
}

/**
 * @param {object} book
 * @param {string} href
 * @returns {object}
 */
function addressBookRecord(book, href) {
  const name = davProperty(book, 'displayname');
  return {
    href,
    displayName: typeof name === 'string' ? name : '',
    description: (() => {
      const value = davProperty(book, 'card:addressbook-description');
      return typeof value === 'string' ? value : '';
    })(),
    ctag: (() => {
      const value = davProperty(book, 'cs:getctag');
      return typeof value === 'string' ? value : '';
    })(),
    syncToken: (() => {
      const value = davProperty(book, 'sync-token');
      return typeof value === 'string' ? value : '';
    })(),
    resource: book,
  };
}

const DEFAULT_PROPS = [
  'displayname', 'resourcetype', 'getetag', 'getcontenttype', 'getcontentlength',
  'getlastmodified', 'sync-token', 'cs:getctag', 'card:addressbook-description',
];

export class CardDavClient {
  /**
   * @param {{baseUrl: string, auth?: {username: string, password: string}|string,
   *   headers?: object, request?: function, connect?: function,
   *   timeout?: number, maxBodyBytes?: number, depth?: string}} options
   */
  constructor(options = {}) {
    if (!options.baseUrl) throw new CardDavError('CardDavClient needs a baseUrl');
    this.baseUrl = String(options.baseUrl).replace(/\/+$/, '');
    this.headers = { ...(options.headers || {}) };
    this.connect = options.connect;
    this.timeout = options.timeout;
    this.maxBodyBytes = options.maxBodyBytes;
    if (typeof options.auth === 'string') {
      this.headers.authorization = options.auth;
    } else if (options.auth && options.auth.username !== undefined) {
      const token = utf8Encode(`${options.auth.username}:${options.auth.password || ''}`);
      this.headers.authorization = `Basic ${base64Encode(token)}`;
    }
    this.request = typeof options.request === 'function'
      ? options.request
      : (request) => this._defaultRequest(request);
  }

  /** @param {object} request */
  async _defaultRequest(request) {
    if (typeof this.connect !== 'function') {
      throw new CardDavError('CardDavClient needs a request() function or a connect() adapter');
    }
    const response = await requestHttp({
      url: request.url,
      method: request.method,
      headers: request.headers,
      body: request.body,
      connect: this.connect,
      timeout: this.timeout,
      maxBodyBytes: this.maxBodyBytes,
    });
    return {
      statusCode: response.statusCode,
      headers: response.headers,
      text: await response.text(),
    };
  }

  /** @param {string} path @returns {string} */
  url(path) {
    if (/^https?:\/\//i.test(String(path))) return String(path);
    return resolveUrl(`${this.baseUrl}/`, String(path));
  }

  /**
   * @param {{method: string, path: string, headers?: object, body?: string,
   *   depth?: string, accept?: string}} request
   * @returns {Promise<{statusCode: number, headers: object, text: string}>}
   */
  async send(request) {
    const headers = {
      ...this.headers,
      ...(request.headers || {}),
    };
    if (request.depth !== undefined) headers.depth = String(request.depth);
    if (request.accept) headers.accept = request.accept;
    if (request.body !== undefined && headerValue(headers, 'content-type') === undefined) {
      headers['content-type'] = 'application/xml; charset=utf-8';
    }
    return await this.request({
      url: this.url(request.path),
      method: request.method,
      headers,
      body: request.body,
    });
  }

  /**
   * @param {string} path
   * @param {{depth?: string, props?: string[]}} [options]
   * @returns {Promise<{resources: DavResource[], syncToken: string|null}>}
   */
  async propfind(path = '/', options = {}) {
    const props = (options.props || DEFAULT_PROPS).map(splitPropName);
    const body = `${XML_HEADER}\n<d:propfind xmlns:d="DAV:" xmlns:card="${CARDDAV_NS}" `
      + `xmlns:cs="${CALENDARSERVER_NS}"><d:prop>${propElements(props)}</d:prop></d:propfind>`;
    const response = await this.send({
      method: 'PROPFIND',
      path,
      depth: options.depth === undefined ? '0' : options.depth,
      body,
    });
    this._expect(response, [207], path);
    return parseDavMultiStatus(response.text);
  }

  /**
   * List the address-book collections under a path.
   * @param {string} [path]
   * @returns {Promise<object[]>}
   */
  async listAddressBooks(path = '/') {
    const { resources } = await this.propfind(path, { depth: '1' });
    return resources
      .filter((resource) => {
        const types = davProperty(resource, 'resourcetype');
        return Array.isArray(types) && types.some((type) => type.local === 'addressbook');
      })
      .map((resource) => addressBookRecord(resource, resource.href));
  }

  /**
   * List contacts in an address book.
   * @param {string} addressBook
   * @param {{props?: string[]}} [options]
   * @returns {Promise<Array<{href: string, etag: string, vcard: VCard|null, text: string}>>}
   */
  async listContacts(addressBook, options = {}) {
    const props = options.props || ['getetag', 'card:address-data', 'resourcetype'];
    const { resources } = await this.propfind(addressBook, { depth: '1', props });
    const bookUrl = this.url(addressBook).replace(/\/+$/, '');
    const contacts = [];
    for (const resource of resources) {
      if (this.url(resource.href).replace(/\/+$/, '') === bookUrl) continue;
      const types = davProperty(resource, 'resourcetype');
      if (Array.isArray(types) && types.some((type) => type.local === 'collection')) continue;
      const text = davProperty(resource, 'card:address-data');
      const etag = davProperty(resource, 'getetag');
      const body = typeof text === 'string' ? text : '';
      contacts.push({
        href: resource.href,
        etag: typeof etag === 'string' ? etag : '',
        text: body,
        vcard: body.trim() ? parseVcardsOne(body) : null,
        resource,
      });
    }
    return contacts;
  }

  /**
   * Fetch one contact body.
   * @param {string} href
   * @returns {Promise<{href: string, etag: string, text: string, vcard: VCard}>}
   */
  async getContact(href) {
    const response = await this.send({
      method: 'GET',
      path: href,
      accept: 'text/vcard, text/x-vcard;q=0.9, */*;q=0.1',
    });
    this._expect(response, [200], href);
    return {
      href,
      etag: headerValue(response.headers, 'etag') || '',
      text: response.text,
      vcard: parseVcardsOne(response.text),
    };
  }

  /**
   * Create or replace a contact.
   * @param {string} href
   * @param {VCard|string} card
   * @param {{etag?: string, create?: boolean}} [options]
   * @returns {Promise<{statusCode: number, etag: string}>}
   */
  async putContact(href, card, options = {}) {
    const text = typeof card === 'string' ? card : card.toString({ fold: false });
    const headers = { 'content-type': 'text/vcard; charset=utf-8' };
    if (options.etag !== undefined) headers['if-match'] = options.etag;
    else if (options.create) headers['if-none-match'] = '*';
    const response = await this.send({ method: 'PUT', path: href, headers, body: text });
    this._expect(response, [200, 201, 204], href);
    return {
      statusCode: response.statusCode,
      etag: headerValue(response.headers, 'etag') || '',
    };
  }

  /**
   * @param {string} href
   * @param {{etag?: string}} [options]
   * @returns {Promise<number>} status code
   */
  async deleteContact(href, options = {}) {
    const headers = {};
    if (options.etag !== undefined) headers['if-match'] = options.etag;
    const response = await this.send({ method: 'DELETE', path: href, headers });
    this._expect(response, [200, 204, 404], href);
    return response.statusCode;
  }

  /**
   * Fetch several contacts with one REPORT.
   * @param {string} addressBook
   * @param {string[]} hrefs
   * @param {{props?: string[]}} [options]
   * @returns {Promise<Array<{href: string, etag: string, vcard: VCard|null, text: string}>>}
   */
  async multiget(addressBook, hrefs, options = {}) {
    const props = (options.props || ['getetag', 'card:address-data']).map(splitPropName);
    const body = `${XML_HEADER}\n<card:addressbook-multiget xmlns:d="DAV:" `
      + `xmlns:card="${CARDDAV_NS}"><d:prop>${propElements(props)}</d:prop>`
      + hrefs.map((href) => `<d:href>${escapeXml(href)}</d:href>`).join('')
      + '</card:addressbook-multiget>';
    const response = await this.send({
      method: 'REPORT',
      path: addressBook,
      depth: '1',
      body,
    });
    this._expect(response, [207], addressBook);
    return parseDavContacts(parseDavMultiStatus(response.text).resources);
  }

  /**
   * Search an address book with `addressbook-query`.
   * @param {string} addressBook
   * @param {{filter?: object|object[], props?: string[], limit?: {nresults: number}}} [options]
   * @returns {Promise<Array<{href: string, etag: string, vcard: VCard|null, text: string}>>}
   */
  async query(addressBook, options = {}) {
    const props = (options.props || ['getetag', 'card:address-data']).map(splitPropName);
    const filters = options.filter ? (Array.isArray(options.filter) ? options.filter : [options.filter]) : [];
    const filterXml = filters.length
      ? `<card:filter test="${filters.some((filter) => filter.test === 'allof') ? 'allof' : 'anyof'}">`
        + filters.map(filterXmlOne).join('')
        + '</card:filter>'
      : '';
    const limitXml = options.limit
      ? `<card:limit><card:nresults>${Number(options.limit.nresults)}</card:nresults></card:limit>`
      : '';
    const body = `${XML_HEADER}\n<card:addressbook-query xmlns:d="DAV:" `
      + `xmlns:card="${CARDDAV_NS}"><d:prop>${propElements(props)}</d:prop>`
      + `${filterXml}${limitXml}</card:addressbook-query>`;
    const response = await this.send({
      method: 'REPORT',
      path: addressBook,
      depth: '1',
      body,
    });
    this._expect(response, [207], addressBook);
    return parseDavContacts(parseDavMultiStatus(response.text).resources);
  }

  /**
   * Fetch a `sync-collection` delta.
   * @param {string} addressBook
   * @param {{syncToken?: string, limit?: number, props?: string[]}} [options]
   * @returns {Promise<{syncToken: string|null, deleted: string[], changed: object[]}>}
   */
  async sync(addressBook, options = {}) {
    const props = (options.props || ['getetag', 'card:address-data']).map(splitPropName);
    const limit = options.limit ? `<d:limit><d:nresults>${Number(options.limit)}</d:nresults></d:limit>` : '';
    const body = `${XML_HEADER}\n<d:sync-collection xmlns:d="DAV:" `
      + `xmlns:card="${CARDDAV_NS}"><d:sync-token>${escapeXml(options.syncToken || '')}</d:sync-token>`
      + '<d:sync-level>1</d:sync-level>'
      + `<d:prop>${propElements(props)}</d:prop>${limit}</d:sync-collection>`;
    const response = await this.send({ method: 'REPORT', path: addressBook, depth: '1', body });
    this._expect(response, [207], addressBook);
    const parsed = parseDavMultiStatus(response.text);
    const deleted = [];
    const changed = [];
    for (const resource of parsed.resources) {
      if (resource.status === 404) deleted.push(resource.href);
      else changed.push(...parseDavContacts([resource]));
    }
    return { syncToken: parsed.syncToken, deleted, changed };
  }

  /** @param {{statusCode: number, text: string}} response @param {number[]} allowed @param {string} href */
  _expect(response, allowed, href) {
    if (allowed.includes(response.statusCode)) return;
    const detail = response.text ? `: ${response.text.slice(0, 200)}` : '';
    throw new CardDavError(
      `CardDAV request failed with HTTP ${response.statusCode}${detail}`,
      { statusCode: response.statusCode, href },
    );
  }
}

/** @param {object} filter @returns {string} */
function filterXmlOne(filter) {
  const name = escapeXml(filter.name || 'FN');
  const match = filter.match || 'contains';
  const value = escapeXml(filter.text === undefined ? filter.value || '' : filter.text);
  const collation = filter.collation || 'i;unicode-casemap';
  const param = filter.parameter
    ? `<card:param-filter name="${escapeXml(filter.parameter)}"/>`
    : '';
  return `<card:prop-filter name="${name}">${param}`
    + `<card:text-match collation="${escapeXml(collation)}" match-type="${escapeXml(match)}">${value}</card:text-match>`
    + '</card:prop-filter>';
}

/** @param {DavResource[]} resources */
function parseDavContacts(resources) {
  const contacts = [];
  for (const resource of resources) {
    const text = davProperty(resource, 'card:address-data');
    const etag = davProperty(resource, 'getetag');
    const body = typeof text === 'string' ? text : '';
    contacts.push({
      href: resource.href,
      etag: typeof etag === 'string' ? etag : '',
      text: body,
      vcard: body.trim() ? parseVcardsOne(body) : null,
      resource,
    });
  }
  return contacts;
}

/** @param {string} text @returns {VCard} */
function parseVcardsOne(text) {
  const cards = parseVCards(text);
  if (cards.length === 0) throw new CardDavError('address-data does not contain a vCard');
  return cards[0];
}

/**
 * @param {object} options
 * @returns {CardDavClient}
 */
export function createCardDavClient(options) {
  return new CardDavClient(options);
}
