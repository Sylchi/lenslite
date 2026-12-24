/**
 * Pure-JS DNS messages (RFC 1035) and a resolver that targets Cloudflare.
 *
 * The codec encodes queries and responses, decodes compressed names and the
 * common record types (A, AAAA, CNAME, NS, PTR, MX, TXT, SOA, SRV, CAA, OPT).
 * Transport is injected as a function, so the same codec runs over UDP in
 * Node, over the portable network stack, or against a synthetic test double.
 * There is no implicit external networking and no dependency on `node:*`.
 *
 * Cloudflare's IPv4 and IPv6 anycast resolvers are exported as constants:
 *
 *   const resolver = new DnsResolver({ transport: udpTransport });
 *   await resolver.resolve('example.com', 'A');
 *
 * A transport has the shape `(queryBytes, context) => Promise<responseBytes>`
 * where `context` is `{ server, family, port, timeout, attempt }`.
 */

import { toBytes, utf8Decode, utf8Encode } from './bytes.js';
import { formatAddress, parseAddress } from './ip.js';
import { randomBytes } from './random.js';

export const DNS_PORT = 53;
export const MAX_UDP_PAYLOAD = 1232;

export const CLOUDFLARE_IPV4 = Object.freeze(['1.1.1.1', '1.0.0.1']);
export const CLOUDFLARE_IPV6 = Object.freeze([
  '2606:4700:4700::1111',
  '2606:4700:4700::1001',
]);
export const CLOUDFLARE_SERVERS = Object.freeze([
  Object.freeze({ address: '1.1.1.1', family: 4 }),
  Object.freeze({ address: '1.0.0.1', family: 4 }),
  Object.freeze({ address: '2606:4700:4700::1111', family: 6 }),
  Object.freeze({ address: '2606:4700:4700::1001', family: 6 }),
]);
export const CLOUDFLARE_DNS = Object.freeze({
  ipv4: CLOUDFLARE_IPV4,
  ipv6: CLOUDFLARE_IPV6,
  servers: CLOUDFLARE_SERVERS,
});

export const TYPE = Object.freeze({
  A: 1,
  NS: 2,
  CNAME: 5,
  SOA: 6,
  PTR: 12,
  MX: 15,
  TXT: 16,
  AAAA: 28,
  SRV: 33,
  OPT: 41,
  ANY: 255,
  CAA: 257,
});

export const RCODE = Object.freeze({
  NOERROR: 0,
  FORMERR: 1,
  SERVFAIL: 2,
  NXDOMAIN: 3,
  NOTIMP: 4,
  REFUSED: 5,
});

export const CLASS = Object.freeze({
  IN: 1,
  CH: 3,
  HS: 4,
  ANY: 255,
});

const TYPE_NAMES = new Map();
for (const [name, code] of Object.entries(TYPE)) TYPE_NAMES.set(code, name);
const RCODE_NAMES = new Map();
for (const [name, code] of Object.entries(RCODE)) RCODE_NAMES.set(code, name);
const CLASS_NAMES = new Map();
for (const [name, code] of Object.entries(CLASS)) CLASS_NAMES.set(code, name);

export class DnsError extends Error {
  /**
   * @param {string} message
   * @param {{server?:string, rcode?:number, cause?:Error, offset?:number}} [options]
   */
  constructor(message, options = {}) {
    super(message);
    this.name = 'DnsError';
    this.server = options.server;
    this.rcode = options.rcode;
    this.offset = options.offset;
    if (options.cause) this.cause = options.cause;
  }
}

/** @param {number} code */
export function typeName(code) {
  return TYPE_NAMES.get(code) ?? `TYPE${code}`;
}

/** @param {number} code */
export function className(code) {
  return CLASS_NAMES.get(code) ?? `CLASS${code}`;
}

/** @param {number} code */
export function rcodeName(code) {
  return RCODE_NAMES.get(code) ?? `RCODE${code}`;
}

/**
 * @param {string|number} type
 * @returns {number}
 */
export function typeCode(type) {
  if (typeof type === 'number') {
    if (!Number.isInteger(type) || type < 0 || type > 0xffff) {
      throw new DnsError(`invalid DNS type ${type}`);
    }
    return type;
  }
  const key = String(type).toUpperCase();
  if (Object.prototype.hasOwnProperty.call(TYPE, key)) return TYPE[key];
  const custom = /^TYPE(\d+)$/.exec(key);
  if (custom) return typeCode(Number(custom[1]));
  throw new DnsError(`unknown DNS record type "${type}"`);
}

/** @param {string|number} rcode */
function rcodeCode(rcode) {
  if (typeof rcode === 'number') return rcode & 0xf;
  const key = String(rcode).toUpperCase();
  if (Object.prototype.hasOwnProperty.call(RCODE, key)) return RCODE[key];
  throw new DnsError(`unknown DNS response code "${rcode}"`);
}

/**
 * Split a presentation-format name into labels and validate the wire limits.
 * @param {string} name
 * @returns {string[]}
 */
export function splitDnsName(name) {
  if (typeof name !== 'string') throw new DnsError('DNS name must be a string');
  if (name === '' || name === '.') return [];
  const absolute = name.endsWith('.');
  const text = absolute ? name.slice(0, -1) : name;
  if (text === '') return [];
  const labels = text.split('.');
  let wireLength = 1;
  for (const label of labels) {
    if (label.length === 0) throw new DnsError(`DNS name "${name}" has an empty label`);
    if (label.length > 63) throw new DnsError(`DNS label "${label}" exceeds 63 bytes`);
    if (!/^[A-Za-z0-9_*\-]+$/.test(label)) {
      throw new DnsError(`DNS label "${label}" must be ASCII letters, digits, '-' or '_'`);
    }
    wireLength += label.length + 1;
  }
  if (wireLength > 255) throw new DnsError(`DNS name "${name}" exceeds 255 wire bytes`);
  return labels;
}

class MessageWriter {
  constructor() {
    /** @type {number[]} */
    this.data = [];
    /** @type {Map<string, number>} */
    this.nameOffsets = new Map();
  }

  get length() {
    return this.data.length;
  }

  /** @param {number} value */
  u8(value) {
    this.data.push(value & 0xff);
  }

  /** @param {number} value */
  u16(value) {
    this.data.push((value >>> 8) & 0xff, value & 0xff);
  }

  /** @param {number} value */
  u32(value) {
    this.data.push((value >>> 24) & 0xff, (value >>> 16) & 0xff,
      (value >>> 8) & 0xff, value & 0xff);
  }

  /** @param {Uint8Array} bytes */
  bytes(bytes) {
    for (const byte of bytes) this.data.push(byte);
  }

  /** @param {number} offset @param {number} value */
  patchU16(offset, value) {
    this.data[offset] = (value >>> 8) & 0xff;
    this.data[offset + 1] = value & 0xff;
  }

  /**
   * @param {string} name
   * @param {{compress?:boolean}} [options]
   */
  name(name, options = {}) {
    const compress = options.compress !== false;
    const labels = splitDnsName(name);
    for (let i = 0; i < labels.length; i++) {
      const suffix = labels.slice(i).join('.').toLowerCase();
      if (compress) {
        const pointer = this.nameOffsets.get(suffix);
        if (pointer !== undefined) {
          this.u16(0xc000 | pointer);
          return;
        }
      }
      if (compress && this.length < 0x4000 && !this.nameOffsets.has(suffix)) {
        this.nameOffsets.set(suffix, this.length);
      }
      const label = labels[i];
      this.u8(label.length);
      for (let j = 0; j < label.length; j++) this.u8(label.charCodeAt(j));
    }
    this.u8(0);
  }

  toBytes() {
    return Uint8Array.from(this.data);
  }
}

/**
 * Read a possibly compressed name.
 * @param {Uint8Array} data
 * @param {number} offset
 * @returns {[string, number]} name and offset just after the name
 */
export function readDnsName(data, offset) {
  /** @type {string[]} */
  const labels = [];
  let cursor = offset;
  let next = offset;
  let jumped = false;
  let wireLength = 1;
  const seen = new Set();
  for (;;) {
    if (cursor >= data.length) throw new DnsError('DNS name is truncated', { offset: cursor });
    if (seen.has(cursor)) throw new DnsError('DNS name compression loop', { offset: cursor });
    seen.add(cursor);
    const length = data[cursor];
    if ((length & 0xc0) === 0xc0) {
      if (cursor + 1 >= data.length) throw new DnsError('DNS pointer is truncated', { offset: cursor });
      const pointer = ((length & 0x3f) << 8) | data[cursor + 1];
      if (!jumped) next = cursor + 2;
      jumped = true;
      cursor = pointer;
      continue;
    }
    if ((length & 0xc0) !== 0) {
      throw new DnsError(`unsupported DNS label type 0x${length.toString(16)}`, { offset: cursor });
    }
    cursor++;
    if (length === 0) {
      if (!jumped) next = cursor;
      break;
    }
    if (length > 63) throw new DnsError('DNS label exceeds 63 bytes', { offset: cursor - 1 });
    if (cursor + length > data.length) throw new DnsError('DNS label is truncated', { offset: cursor });
    let label = '';
    for (let i = 0; i < length; i++) label += String.fromCharCode(data[cursor + i]);
    labels.push(label);
    wireLength += length + 1;
    if (wireLength > 255) throw new DnsError('DNS name exceeds 255 bytes', { offset });
    cursor += length;
  }
  return [labels.length ? labels.join('.') : '.', next];
}

/** @param {Uint8Array} data @param {number} offset */
function readU16(data, offset) {
  if (offset + 2 > data.length) throw new DnsError('DNS message is truncated', { offset });
  return (data[offset] << 8) | data[offset + 1];
}

/** @param {Uint8Array} data @param {number} offset */
function readU32(data, offset) {
  if (offset + 4 > data.length) throw new DnsError('DNS message is truncated', { offset });
  return ((data[offset] * 0x1000000) + (data[offset + 1] << 16) +
    (data[offset + 2] << 8) + data[offset + 3]) >>> 0;
}

/** @param {Uint8Array} data @param {number} offset @param {number} length */
function ascii(data, offset, length) {
  let text = '';
  for (let i = 0; i < length; i++) text += String.fromCharCode(data[offset + i]);
  return text;
}

/**
 * @param {Uint8Array} data
 * @param {number} type
 * @param {number} offset
 * @param {number} end
 */
function parseRdata(data, type, offset, end) {
  switch (type) {
    case TYPE.A: {
      if (end - offset !== 4) throw new DnsError('A record must contain 4 bytes', { offset });
      return { data: formatAddress(data.subarray(offset, end)) };
    }
    case TYPE.AAAA: {
      if (end - offset !== 16) throw new DnsError('AAAA record must contain 16 bytes', { offset });
      return { data: formatAddress(data.subarray(offset, end)) };
    }
    case TYPE.NS:
    case TYPE.CNAME:
    case TYPE.PTR: {
      const [name, next] = readDnsName(data, offset);
      if (next !== end) throw new DnsError('name record has trailing data', { offset });
      return { data: name };
    }
    case TYPE.MX: {
      if (offset + 2 > end) throw new DnsError('MX record is truncated', { offset });
      const preference = readU16(data, offset);
      const [exchange, next] = readDnsName(data, offset + 2);
      if (next !== end) throw new DnsError('MX exchange has trailing data', { offset });
      return { data: { preference, exchange } };
    }
    case TYPE.TXT: {
      /** @type {string[]} */
      const strings = [];
      let cursor = offset;
      while (cursor < end) {
        const length = data[cursor++];
        if (cursor + length > end) throw new DnsError('TXT string is truncated', { offset: cursor - 1 });
        strings.push(utf8Decode(data.subarray(cursor, cursor + length)));
        cursor += length;
      }
      return { data: strings, text: strings.join('') };
    }
    case TYPE.SOA: {
      const [mname, afterMname] = readDnsName(data, offset);
      const [rname, afterRname] = readDnsName(data, afterMname);
      if (afterRname + 20 !== end) throw new DnsError('SOA record has the wrong length', { offset: afterRname });
      const dataValue = {
        mname,
        rname,
        serial: readU32(data, afterRname),
        refresh: readU32(data, afterRname + 4),
        retry: readU32(data, afterRname + 8),
        expire: readU32(data, afterRname + 12),
        minimum: readU32(data, afterRname + 16),
      };
      return { data: dataValue };
    }
    case TYPE.SRV: {
      if (offset + 6 > end) throw new DnsError('SRV record is truncated', { offset });
      const priority = readU16(data, offset);
      const weight = readU16(data, offset + 2);
      const port = readU16(data, offset + 4);
      const [target, next] = readDnsName(data, offset + 6);
      if (next !== end) throw new DnsError('SRV target has trailing data', { offset });
      return { data: { priority, weight, port, target } };
    }
    case TYPE.CAA: {
      if (offset + 2 > end) throw new DnsError('CAA record is truncated', { offset });
      const flags = data[offset];
      const tagLength = data[offset + 1];
      if (offset + 2 + tagLength > end) throw new DnsError('CAA tag is truncated', { offset });
      const tag = ascii(data, offset + 2, tagLength);
      const value = utf8Decode(data.subarray(offset + 2 + tagLength, end));
      return { data: { flags, tag, value } };
    }
    case TYPE.OPT: {
      /** @type {Array<{code:number, data:Uint8Array}>} */
      const options = [];
      let cursor = offset;
      while (cursor < end) {
        if (cursor + 4 > end) throw new DnsError('OPT option header is truncated', { offset: cursor });
        const code = readU16(data, cursor);
        const length = readU16(data, cursor + 2);
        cursor += 4;
        if (cursor + length > end) throw new DnsError('OPT option data is truncated', { offset: cursor });
        options.push({ code, data: data.slice(cursor, cursor + length) });
        cursor += length;
      }
      return {
        data: {
          udpPayloadSize: 0,
          extendedRcode: 0,
          version: 0,
          flags: 0,
          options,
        },
      };
    }
    default:
      return { data: data.slice(offset, end) };
  }
}

/**
 * @param {Uint8Array} data
 * @param {number} offset
 */
function parseRecord(data, offset) {
  const [name, afterName] = readDnsName(data, offset);
  offset = afterName;
  if (offset + 10 > data.length) throw new DnsError('DNS record header is truncated', { offset });
  const type = readU16(data, offset);
  const recordClass = readU16(data, offset + 2);
  const ttl = readU32(data, offset + 4);
  const length = readU16(data, offset + 8);
  offset += 10;
  if (offset + length > data.length) throw new DnsError('DNS record data is truncated', { offset });
  const end = offset + length;
  const parsed = parseRdata(data, type, offset, end);
  if (type === TYPE.OPT) {
    parsed.data.udpPayloadSize = recordClass;
    parsed.data.extendedRcode = (ttl >>> 24) & 0xff;
    parsed.data.version = (ttl >>> 16) & 0xff;
    parsed.data.flags = ttl & 0xffff;
  }
  return [{
    name,
    type,
    typeName: typeName(type),
    class: recordClass,
    className: className(recordClass),
    ttl,
    length,
    data: parsed.data,
    ...(parsed.text !== undefined ? { text: parsed.text } : {}),
  }, end];
}

/**
 * Parse a DNS message.
 * @param {Uint8Array|ArrayBuffer|ArrayBufferView|number[]} input
 */
export function parseDnsMessage(input) {
  const data = toBytes(input);
  if (data.length < 12) throw new DnsError('DNS message is shorter than a header');
  const id = readU16(data, 0);
  const flagsWord = readU16(data, 2);
  const qdcount = readU16(data, 4);
  const ancount = readU16(data, 6);
  const nscount = readU16(data, 8);
  const arcount = readU16(data, 10);
  const flags = {
    qr: (flagsWord & 0x8000) !== 0,
    opcode: (flagsWord >>> 11) & 0x0f,
    aa: (flagsWord & 0x0400) !== 0,
    tc: (flagsWord & 0x0200) !== 0,
    rd: (flagsWord & 0x0100) !== 0,
    ra: (flagsWord & 0x0080) !== 0,
    z: (flagsWord & 0x0040) !== 0,
    ad: (flagsWord & 0x0020) !== 0,
    cd: (flagsWord & 0x0010) !== 0,
    rcode: flagsWord & 0x000f,
  };

  let offset = 12;
  /** @type {Array<{name:string, type:number, typeName:string, class:number, className:string}>} */
  const questions = [];
  for (let i = 0; i < qdcount; i++) {
    const [name, afterName] = readDnsName(data, offset);
    offset = afterName;
    if (offset + 4 > data.length) throw new DnsError('DNS question is truncated', { offset });
    const type = readU16(data, offset);
    const questionClass = readU16(data, offset + 2);
    offset += 4;
    questions.push({
      name,
      type,
      typeName: typeName(type),
      class: questionClass,
      className: className(questionClass),
    });
  }

  /** @returns {Array<object>} */
  function records(count) {
    const out = [];
    for (let i = 0; i < count; i++) {
      const [record, next] = parseRecord(data, offset);
      out.push(record);
      offset = next;
    }
    return out;
  }

  const answers = records(ancount);
  const authorities = records(nscount);
  const additionals = records(arcount);
  if (offset !== data.length) throw new DnsError('DNS message has trailing bytes', { offset });

  return {
    id,
    flags,
    rcode: flags.rcode,
    rcodeName: rcodeName(flags.rcode),
    questions,
    answers,
    authorities,
    additionals,
    raw: data,
  };
}

/**
 * Build a query message.
 * @param {{name:string, type?:string|number, typeCode?:number, id?:number,
 *          recursionDesired?:boolean, edns?:boolean, dnssec?:boolean,
 *          payloadSize?:number}} options
 */
export function buildQuery(options) {
  const name = options.name;
  const type = options.typeCode ?? typeCode(options.type ?? 'A');
  const id = options.id === undefined ? randomId() : options.id;
  if (!Number.isInteger(id) || id < 0 || id > 0xffff) throw new DnsError(`invalid DNS id ${id}`);
  const edns = options.edns === true;
  const writer = new MessageWriter();
  writer.u16(id);
  writer.u16(options.recursionDesired === false ? 0 : 0x0100);
  writer.u16(1);
  writer.u16(0);
  writer.u16(0);
  writer.u16(edns ? 1 : 0);
  writer.name(name, { compress: false });
  writer.u16(type);
  writer.u16(CLASS.IN);
  if (edns) {
    writer.u8(0); // root name
    writer.u16(TYPE.OPT);
    writer.u16(options.payloadSize ?? MAX_UDP_PAYLOAD);
    writer.u32(options.dnssec === true ? 0x00008000 : 0);
    writer.u16(0);
  }
  return { id, name, type, typeName: typeName(type), bytes: writer.toBytes() };
}

/**
 * Encode just the query bytes.
 * @param {object} options
 * @returns {Uint8Array}
 */
export function encodeQuery(options) {
  return buildQuery(options).bytes;
}

/** @returns {number} */
function randomId() {
  const bytes = randomBytes(2);
  return (bytes[0] << 8) | bytes[1];
}

/** @param {object} writer @param {number} type @param {object} record */
function writeRdata(writer, type, record) {
  const value = record.data ?? record.value ?? record.rdata;
  switch (type) {
    case TYPE.A: {
      const address = typeof value === 'string' ? value : record.address;
      const bytes = parseAddress(address);
      if (bytes.length !== 4) throw new DnsError(`${address} is not an IPv4 address`);
      writer.bytes(bytes);
      return;
    }
    case TYPE.AAAA: {
      const address = typeof value === 'string' ? value : record.address;
      const bytes = parseAddress(address);
      if (bytes.length !== 16) throw new DnsError(`${address} is not an IPv6 address`);
      writer.bytes(bytes);
      return;
    }
    case TYPE.NS:
    case TYPE.CNAME:
    case TYPE.PTR:
      writer.name(typeof value === 'string' ? value : record.target);
      return;
    case TYPE.MX: {
      const mx = typeof value === 'string'
        ? { preference: record.preference ?? 10, exchange: value }
        : value;
      writer.u16(mx.preference ?? record.preference ?? 10);
      writer.name(mx.exchange ?? record.exchange);
      return;
    }
    case TYPE.TXT: {
      const strings = Array.isArray(value)
        ? value
        : typeof value === 'string' ? [value] : [record.text ?? ''];
      for (const text of strings) {
        const bytes = utf8Encode(String(text));
        if (bytes.length > 255) throw new DnsError('TXT string exceeds 255 bytes');
        writer.u8(bytes.length);
        writer.bytes(bytes);
      }
      return;
    }
    case TYPE.SOA: {
      const soa = value;
      writer.name(soa.mname);
      writer.name(soa.rname);
      writer.u32(soa.serial ?? 0);
      writer.u32(soa.refresh ?? 0);
      writer.u32(soa.retry ?? 0);
      writer.u32(soa.expire ?? 0);
      writer.u32(soa.minimum ?? 0);
      return;
    }
    case TYPE.SRV: {
      const srv = value;
      writer.u16(srv.priority ?? 0);
      writer.u16(srv.weight ?? 0);
      writer.u16(srv.port ?? 0);
      writer.name(srv.target);
      return;
    }
    case TYPE.CAA: {
      const caa = value;
      const tag = utf8Encode(caa.tag ?? '');
      const text = utf8Encode(caa.value ?? '');
      if (tag.length > 255) throw new DnsError('CAA tag exceeds 255 bytes');
      writer.u8(caa.flags ?? 0);
      writer.u8(tag.length);
      writer.bytes(tag);
      writer.bytes(text);
      return;
    }
    case TYPE.OPT: {
      const opt = value ?? {};
      const options = opt.options ?? [];
      for (const option of options) {
        const bytes = toBytes(option.data ?? []);
        writer.u16(option.code);
        writer.u16(bytes.length);
        writer.bytes(bytes);
      }
      return;
    }
    default: {
      if (value instanceof Uint8Array) {
        writer.bytes(value);
        return;
      }
      throw new DnsError(`cannot encode record type ${typeName(type)} without raw rdata`);
    }
  }
}

/**
 * Encode a response to a query.
 *
 * @param {object|Uint8Array} query parsed query or query bytes
 * @param {Array<object>} [answers]
 * @param {{authorities?:Array<object>, additionals?:Array<object>,
 *          rcode?:string|number, authoritative?:boolean,
 *          recursionAvailable?:boolean, authenticData?:boolean,
 *          checkingDisabled?:boolean, ttl?:number}} [options]
 * @returns {Uint8Array}
 */
export function buildResponse(query, answers = [], options = {}) {
  const parsed = query instanceof Uint8Array || ArrayBuffer.isView(query) || query instanceof ArrayBuffer
    ? parseDnsMessage(query)
    : query;
  if (!parsed || !Array.isArray(parsed.questions)) throw new DnsError('buildResponse needs a parsed query');
  const id = parsed.id;
  if (!Number.isInteger(id) || id < 0 || id > 0xffff) throw new DnsError(`invalid DNS id ${id}`);
  const rcode = rcodeCode(options.rcode ?? 0);
  let flags = 0x8000 | (rcode & 0xf);
  if (parsed.flags && parsed.flags.opcode) flags |= parsed.flags.opcode << 11;
  if (options.authoritative) flags |= 0x0400;
  if (parsed.flags && parsed.flags.rd) flags |= 0x0100;
  if (options.recursionAvailable !== false) flags |= 0x0080;
  if (options.authenticData) flags |= 0x0020;
  if (options.checkingDisabled || (parsed.flags && parsed.flags.cd)) flags |= 0x0010;

  const authorities = options.authorities ?? [];
  const additionals = options.additionals ?? [];
  const writer = new MessageWriter();
  writer.u16(id);
  writer.u16(flags);
  writer.u16(parsed.questions.length);
  writer.u16(answers.length);
  writer.u16(authorities.length);
  writer.u16(additionals.length);
  for (const question of parsed.questions) {
    writer.name(question.name);
    writer.u16(question.type);
    writer.u16(question.class ?? CLASS.IN);
  }

  const defaultName = parsed.questions.length ? parsed.questions[0].name : '.';
  /** @param {object} record */
  function writeRecord(record) {
    const type = record.typeCode ?? typeCode(record.type ?? 'A');
    writer.name(record.name ?? (type === TYPE.OPT ? '.' : defaultName));
    writer.u16(type);
    let recordClass = record.class ?? CLASS.IN;
    let ttl = record.ttl ?? options.ttl ?? 60;
    if (type === TYPE.OPT) {
      const opt = record.data ?? record.value ?? {};
      recordClass = record.class ?? opt.udpPayloadSize ?? MAX_UDP_PAYLOAD;
      ttl = record.ttl ?? ((((opt.extendedRcode ?? 0) & 0xff) << 24) |
        (((opt.version ?? 0) & 0xff) << 16) | ((opt.flags ?? 0) & 0xffff));
    }
    writer.u16(recordClass);
    writer.u32(ttl);
    const lengthOffset = writer.length;
    writer.u16(0);
    const start = writer.length;
    writeRdata(writer, type, record);
    writer.patchU16(lengthOffset, writer.length - start);
  }
  for (const record of answers) writeRecord(record);
  for (const record of authorities) writeRecord(record);
  for (const record of additionals) writeRecord(record);
  return writer.toBytes();
}

/** Alias with an explicit name. */
export const encodeResponse = buildResponse;

/**
 * Resolver with Cloudflare defaults and retry/fallback across servers.
 *
 * The transport owns the actual I/O and must implement its own timeout; the
 * `timeout` value is passed through in the context.
 */
export class DnsResolver {
  /**
   * @param {{transport:(query:Uint8Array, context:object)=>Promise<Uint8Array>,
   *          servers?:Array<{address:string, family:number}|string>,
   *          port?:number, attempts?:number, timeout?:number, family?:0|4|6,
   *          edns?:boolean, dnssec?:boolean}} options
   */
  constructor(options) {
    if (!options || typeof options.transport !== 'function') {
      throw new TypeError('DnsResolver requires a transport function');
    }
    this.transport = options.transport;
    this.servers = (options.servers ?? CLOUDFLARE_SERVERS).map((server) =>
      typeof server === 'string'
        ? { address: server, family: parseAddress(server).length === 16 ? 6 : 4 }
        : server);
    this.port = options.port ?? DNS_PORT;
    this.attempts = options.attempts ?? 2;
    this.timeout = options.timeout ?? 2000;
    this.family = options.family ?? 0;
    this.edns = options.edns !== false;
    this.dnssec = options.dnssec === true;
  }

  /** @param {0|4|6} [family] */
  serversFor(family = this.family) {
    const list = family ? this.servers.filter((server) => server.family === family) : this.servers;
    if (list.length === 0) throw new DnsError(`no DNS servers configured for IPv${family}`);
    return list;
  }

  /**
   * Send one question and return the parsed response. Retries and moves to the
   * next server on transport errors, truncated responses and retryable rcodes.
   *
   * @param {string} name
   * @param {string|number} [type]
   * @param {{id?:number, family?:0|4|6, timeout?:number, edns?:boolean,
   *          dnssec?:boolean, attempts?:number}} [options]
   */
  async query(name, type = 'A', options = {}) {
    const qtype = typeCode(type);
    const servers = this.serversFor(options.family);
    const attempts = options.attempts ?? this.attempts;
    let lastError = null;
    for (let attempt = 0; attempt < attempts; attempt++) {
      for (const server of servers) {
        const query = buildQuery({
          name,
          typeCode: qtype,
          id: options.id,
          edns: options.edns ?? this.edns,
          dnssec: options.dnssec ?? this.dnssec,
        });
        try {
          const response = await this.transport(query.bytes, {
            server: server.address,
            family: server.family,
            port: this.port,
            timeout: options.timeout ?? this.timeout,
            attempt,
          });
          const parsed = parseDnsMessage(response);
          if (parsed.id !== query.id) {
            throw new DnsError(`DNS response id ${parsed.id} does not match query ${query.id}`,
              { server: server.address });
          }
          if (!parsed.flags.qr) {
            throw new DnsError('DNS response is not marked as a response', { server: server.address });
          }
          if (parsed.questions.length > 0) {
            const question = parsed.questions[0];
            const expectedName = name === '.' ? '.' : name.replace(/\.$/, '').toLowerCase();
            if (question.name.toLowerCase() !== expectedName || question.type !== qtype) {
              throw new DnsError(`DNS response question ${question.name}/${question.typeName} ` +
                `does not match ${name}/${typeName(qtype)}`, { server: server.address });
            }
          }
          if (parsed.flags.tc) {
            lastError = new DnsError('DNS response is truncated', {
              server: server.address, rcode: parsed.rcode,
            });
            continue;
          }
          parsed.server = server.address;
          parsed.questionName = name;
          parsed.questionType = qtype;
          if (parsed.rcode !== RCODE.NOERROR && parsed.rcode !== RCODE.NXDOMAIN) {
            lastError = new DnsError(
              `DNS ${rcodeName(parsed.rcode)} from ${server.address}`,
              { server: server.address, rcode: parsed.rcode });
            continue;
          }
          return parsed;
        } catch (error) {
          lastError = error instanceof DnsError
            ? error
            : new DnsError(`DNS transport failed: ${error && error.message ? error.message : error}`,
              { server: server.address, cause: error });
        }
      }
    }
    if (lastError) throw lastError;
    throw new DnsError('DNS query failed without a response');
  }

  /**
   * Answer values for one question type. NXDOMAIN and an empty answer section
   * both produce an empty array.
   *
   * @param {string} name
   * @param {string|number} [type]
   * @param {object} [options]
   */
  async resolve(name, type = 'A', options = {}) {
    const qtype = typeCode(type);
    const response = await this.query(name, qtype, options);
    if (response.rcode === RCODE.NXDOMAIN) return [];
    return response.answers
      .filter((record) => qtype === TYPE.ANY || record.type === qtype)
      .map((record) => record.data);
  }

  /** @param {string} name @param {object} [options] */
  async resolve4(name, options = {}) {
    return this.resolve(name, 'A', options);
  }

  /** @param {string} name @param {object} [options] */
  async resolve6(name, options = {}) {
    return this.resolve(name, 'AAAA', options);
  }

  /**
   * Resolve several record types in parallel.
   * @param {string} name
   * @param {{types?:Array<string|number>, [key:string]:any}} [options]
   * @returns {Promise<Record<string, any[]>>}
   */
  async lookup(name, options = {}) {
    const types = options.types ?? ['A', 'AAAA'];
    const results = await Promise.all(types.map((type) => this.resolve(name, type, options)));
    /** @type {Record<string, any[]>} */
    const out = {};
    types.forEach((type, index) => {
      out[typeof type === 'number' ? typeName(type) : String(type).toUpperCase()] = results[index];
    });
    return out;
  }
}

/** @param {object} options */
export function createDnsResolver(options) {
  return new DnsResolver(options);
}
