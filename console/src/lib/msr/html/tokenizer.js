/**
 * HTML tokenizer.
 *
 * Produces the token stream the tree builder consumes: doctype, start tag
 * (with lower-cased names and decoded attribute values), end tag, text,
 * comment and EOF. Raw-text elements (`script`, `style`, `textarea`, `title`,
 * ...) switch the tokenizer into a mode that copies bytes until the matching
 * end tag; `textarea`/`title` additionally decode character references.
 *
 * This is a portable subset, not a byte-for-byte HTML5 tokenizer: duplicate
 * attributes keep the first value, bogus markup becomes text or a comment, and
 * named references require the trailing semicolon.
 */

import { decodeEntities } from './entities.js';

/** @typedef {{type:'doctype', name:string, publicId:string, systemId:string}} DoctypeToken */
/** @typedef {{type:'startTag', name:string, attributes:Array<{name:string,value:string}>, selfClosing:boolean}} StartTagToken */
/** @typedef {{type:'endTag', name:string}} EndTagToken */
/** @typedef {{type:'text', data:string}} TextToken */
/** @typedef {{type:'comment', data:string}} CommentToken */
/** @typedef {{type:'eof'}} EofToken */
/** @typedef {DoctypeToken|StartTagToken|EndTagToken|TextToken|CommentToken|EofToken} Token */

const RAW_TEXT = new Map([
  ['script', false], ['style', false], ['xmp', false], ['iframe', false],
  ['noembed', false], ['noframes', false], ['plaintext', false],
  ['textarea', true], ['title', true],
]);

/** @param {number} c */
function isWhitespace(c) {
  return c === 0x20 || c === 0x09 || c === 0x0a || c === 0x0c || c === 0x0d;
}

/** @param {number} c */
function isAsciiAlpha(c) {
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
}

export class Tokenizer {
  /** @param {string} source */
  constructor(source) {
    this.source = String(source);
    this.lower = this.source.toLowerCase();
    this.pos = 0;
    /** @type {{name:string, decode:boolean}|null} */
    this.raw = null;
    /** @type {number[]|null} lazily built newline offsets for line lookup */
    this._lineStarts = null;
  }

  /** @returns {Token} */
  next() {
    for (;;) {
      const start = this.pos;
      let token;
      if (this.raw) {
        token = this._rawText();
        if (token.type === 'text' && token.data === '') continue;
      } else if (this.pos >= this.source.length) {
        token = { type: 'eof' };
      } else if (this.source[this.pos] === '<') {
        token = this._markup();
        if (!token) continue; // pos moved past '<' into text mode
      } else {
        token = this._text();
      }
      const where = this._where(start);
      return { ...token, line: where.line, column: where.column };
    }
  }

  /**
   * 1-based line/column of a source offset. Used for located diagnostics.
   * @param {number} offset
   */
  _where(offset) {
    if (!this._lineStarts) {
      const starts = [0];
      for (let i = 0; i < this.source.length; i++) {
        if (this.source[i] === '\n') starts.push(i + 1);
      }
      this._lineStarts = starts;
    }
    const starts = this._lineStarts;
    let low = 0;
    let high = starts.length - 1;
    while (low < high) {
      const mid = (low + high + 1) >> 1;
      if (starts[mid] <= offset) low = mid;
      else high = mid - 1;
    }
    return { line: low + 1, column: offset - starts[low] + 1 };
  }

  /** @returns {Token} */
  _text() {
    const start = this.pos;
    const next = this.source.indexOf('<', start);
    const end = next < 0 ? this.source.length : next;
    this.pos = end;
    return { type: 'text', data: decodeEntities(this.source.slice(start, end)) };
  }

  /** @returns {Token|null} null when the '<' did not begin markup */
  _markup() {
    const src = this.source;
    const start = this.pos;
    if (src.startsWith('<!--', start)) {
      const end = src.indexOf('-->', start + 4);
      if (end < 0) {
        this.pos = src.length;
        return { type: 'comment', data: src.slice(start + 4) };
      }
      this.pos = end + 3;
      return { type: 'comment', data: src.slice(start + 4, end) };
    }
    if (/^<!doctype/i.test(src.slice(start, start + 9))) {
      return this._doctype();
    }
    if (src.startsWith('<![CDATA[', start)) {
      const end = src.indexOf(']]>', start + 9);
      if (end < 0) {
        this.pos = src.length;
        return { type: 'text', data: src.slice(start + 9) };
      }
      this.pos = end + 3;
      return { type: 'text', data: src.slice(start + 9, end) };
    }
    if (src[start + 1] === '!') {
      return this._bogusComment(start + 2);
    }
    if (src[start + 1] === '?') {
      return this._bogusComment(start + 2);
    }
    if (src[start + 1] === '/') {
      if (isAsciiAlpha(src.charCodeAt(start + 2))) return this._endTag();
      this.pos = start + 2;
      return { type: 'text', data: '</' };
    }
    if (isAsciiAlpha(src.charCodeAt(start + 1))) {
      return this._startTag();
    }
    this.pos = start + 1;
    return { type: 'text', data: '<' };
  }

  /** @returns {CommentToken} */
  _bogusComment(bodyStart) {
    const end = this.source.indexOf('>', bodyStart);
    if (end < 0) {
      this.pos = this.source.length;
      return { type: 'comment', data: this.source.slice(bodyStart) };
    }
    this.pos = end + 1;
    return { type: 'comment', data: this.source.slice(bodyStart, end) };
  }

  /** @returns {DoctypeToken} */
  _doctype() {
    const src = this.source;
    let i = this.pos + 9;
    let quote = '';
    while (i < src.length) {
      const c = src[i];
      if (quote) {
        if (c === quote) quote = '';
      } else if (c === '"' || c === "'") {
        quote = c;
      } else if (c === '>') {
        break;
      }
      i++;
    }
    const body = src.slice(this.pos + 9, i).trim();
    this.pos = i < src.length ? i + 1 : src.length;
    const nameMatch = /^([^\s>]+)/.exec(body);
    const name = nameMatch ? nameMatch[1].toLowerCase() : '';
    let publicId = '';
    let systemId = '';
    const pub = /\bPUBLIC\s+("([^"]*)"|'([^']*)')(?:\s+("([^"]*)"|'([^']*)'))?/i.exec(body);
    if (pub) {
      publicId = pub[2] ?? pub[3] ?? '';
      systemId = pub[5] ?? pub[6] ?? '';
    } else {
      const sys = /\bSYSTEM\s+("([^"]*)"|'([^']*)')/i.exec(body);
      if (sys) systemId = sys[2] ?? sys[3] ?? '';
    }
    return { type: 'doctype', name, publicId, systemId };
  }

  /** @returns {StartTagToken|TextToken} */
  _startTag() {
    const src = this.source;
    this.pos++; // '<'
    const name = this._name();
    /** @type {Array<{name:string,value:string}>} */
    const attributes = [];
    const seen = new Set();
    let selfClosing = false;
    while (this.pos < src.length) {
      while (this.pos < src.length && isWhitespace(src.charCodeAt(this.pos))) this.pos++;
      if (this.pos >= src.length) break;
      const c = src[this.pos];
      if (c === '>') {
        this.pos++;
        break;
      }
      if (c === '/' && src[this.pos + 1] === '>') {
        selfClosing = true;
        this.pos += 2;
        break;
      }
      if (c === '/') {
        this.pos++;
        continue;
      }
      const attrName = this._attributeName();
      if (!attrName) {
        this.pos++;
        continue;
      }
      while (this.pos < src.length && isWhitespace(src.charCodeAt(this.pos))) this.pos++;
      let value = '';
      if (src[this.pos] === '=') {
        this.pos++;
        while (this.pos < src.length && isWhitespace(src.charCodeAt(this.pos))) this.pos++;
        const quote = src[this.pos];
        if (quote === '"' || quote === "'") {
          this.pos++;
          const end = src.indexOf(quote, this.pos);
          if (end < 0) {
            value = src.slice(this.pos);
            this.pos = src.length;
          } else {
            value = src.slice(this.pos, end);
            this.pos = end + 1;
          }
        } else {
          const begin = this.pos;
          while (this.pos < src.length) {
            const ch = src[this.pos];
            if (isWhitespace(src.charCodeAt(this.pos)) || ch === '>') break;
            this.pos++;
          }
          value = src.slice(begin, this.pos);
        }
      }
      if (!seen.has(attrName)) {
        seen.add(attrName);
        attributes.push({ name: attrName, value: decodeEntities(value) });
      }
    }
    const raw = RAW_TEXT.get(name);
    if (raw !== undefined) {
      this.raw = { name, decode: raw };
    }
    return { type: 'startTag', name, attributes, selfClosing };
  }

  /** @returns {EndTagToken|TextToken} */
  _endTag() {
    const src = this.source;
    this.pos += 2; // '</'
    const name = this._name();
    if (!name) {
      return { type: 'text', data: '</' };
    }
    while (this.pos < src.length && src[this.pos] !== '>') this.pos++;
    if (this.pos < src.length) this.pos++;
    return { type: 'endTag', name };
  }

  /** @returns {string} */
  _name() {
    const src = this.source;
    const begin = this.pos;
    while (this.pos < src.length) {
      const c = src.charCodeAt(this.pos);
      if (isWhitespace(c) || c === 0x2f || c === 0x3e) break;
      this.pos++;
    }
    return src.slice(begin, this.pos).toLowerCase();
  }

  /** @returns {string} */
  _attributeName() {
    const src = this.source;
    const begin = this.pos;
    while (this.pos < src.length) {
      const ch = src[this.pos];
      if (isWhitespace(src.charCodeAt(this.pos)) || ch === '=' || ch === '>' || ch === '/') break;
      this.pos++;
    }
    return src.slice(begin, this.pos).toLowerCase();
  }

  /** @returns {TextToken} */
  _rawText() {
    const src = this.source;
    const raw = /** @type {{name:string, decode:boolean}} */ (this.raw);
    if (raw.name === 'plaintext') {
      const data = src.slice(this.pos);
      this.pos = src.length;
      this.raw = null;
      return { type: 'text', data: raw.decode ? decodeEntities(data) : data };
    }
    const needle = `</${raw.name}`;
    let index = this.pos;
    for (;;) {
      index = this.lower.indexOf(needle, index);
      if (index < 0) {
        const data = src.slice(this.pos);
        this.pos = src.length;
        this.raw = null;
        return { type: 'text', data: raw.decode ? decodeEntities(data) : data };
      }
      const after = src.charCodeAt(index + needle.length);
      if (Number.isNaN(after) || isWhitespace(after) || after === 0x2f || after === 0x3e) {
        break;
      }
      index += needle.length;
    }
    const data = src.slice(this.pos, index);
    this.pos = index;
    this.raw = null;
    return { type: 'text', data: raw.decode ? decodeEntities(data) : data };
  }
}

/**
 * Tokenize a complete HTML string.
 * @param {string} source
 * @returns {Token[]}
 */
export function tokenize(source) {
  const tokenizer = new Tokenizer(source);
  /** @type {Token[]} */
  const tokens = [];
  for (;;) {
    const token = tokenizer.next();
    tokens.push(token);
    if (token.type === 'eof') return tokens;
  }
}
