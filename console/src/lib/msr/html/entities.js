/**
 * HTML character reference decoding.
 *
 * The table is deliberately a portable, dependency-free subset of the HTML
 * named references (the common Latin-1, punctuation, currency, arrow and
 * symbol names). Unknown names are left literal rather than guessed, and
 * numeric references use the HTML replacement rules for NUL, surrogates,
 * out-of-range values and the C1 control range.
 */

/** @type {Record<string, string>} */
const NAMED = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'",
  nbsp: '\u00a0', iexcl: '\u00a1', cent: '\u00a2', pound: '\u00a3',
  curren: '\u00a4', yen: '\u00a5', brvbar: '\u00a6', sect: '\u00a7',
  uml: '\u00a8', copy: '\u00a9', ordf: '\u00aa', laquo: '\u00ab',
  not: '\u00ac', shy: '\u00ad', reg: '\u00ae', macr: '\u00af',
  deg: '\u00b0', plusmn: '\u00b1', sup2: '\u00b2', sup3: '\u00b3',
  acute: '\u00b4', micro: '\u00b5', para: '\u00b6', middot: '\u00b7',
  cedil: '\u00b8', sup1: '\u00b9', ordm: '\u00ba', raquo: '\u00bb',
  frac14: '\u00bc', frac12: '\u00bd', frac34: '\u00be', iquest: '\u00bf',
  times: '\u00d7', divide: '\u00f7', szlig: '\u00df',
  agrave: '\u00e0', aacute: '\u00e1', acirc: '\u00e2', atilde: '\u00e3',
  auml: '\u00e4', aring: '\u00e5', aelig: '\u00e6', ccedil: '\u00e7',
  egrave: '\u00e8', eacute: '\u00e9', ecirc: '\u00ea', euml: '\u00eb',
  igrave: '\u00ec', iacute: '\u00ed', icirc: '\u00ee', iuml: '\u00ef',
  eth: '\u00f0', ntilde: '\u00f1', ograve: '\u00f2', oacute: '\u00f3',
  ocirc: '\u00f4', otilde: '\u00f5', ouml: '\u00f6', oslash: '\u00f8',
  ugrave: '\u00f9', uacute: '\u00fa', ucirc: '\u00fb', uuml: '\u00fc',
  yacute: '\u00fd', thorn: '\u00fe', yuml: '\u00ff',
  OElig: '\u0152', oelig: '\u0153', Scaron: '\u0160', scaron: '\u0161',
  Yuml: '\u0178', fnof: '\u0192',
  circ: '\u02c6', tilde: '\u02dc',
  Alpha: '\u0391', Beta: '\u0392', Gamma: '\u0393', Delta: '\u0394',
  Epsilon: '\u0395', Zeta: '\u0396', Eta: '\u0397', Theta: '\u0398',
  Iota: '\u0399', Kappa: '\u039a', Lambda: '\u039b', Mu: '\u039c',
  Nu: '\u039d', Xi: '\u039e', Omicron: '\u039f', Pi: '\u03a0',
  Rho: '\u03a1', Sigma: '\u03a3', Tau: '\u03a4', Upsilon: '\u03a5',
  Phi: '\u03a6', Chi: '\u03a7', Psi: '\u03a8', Omega: '\u03a9',
  alpha: '\u03b1', beta: '\u03b2', gamma: '\u03b3', delta: '\u03b4',
  epsilon: '\u03b5', zeta: '\u03b6', eta: '\u03b7', theta: '\u03b8',
  iota: '\u03b9', kappa: '\u03ba', lambda: '\u03bb', mu: '\u03bc',
  nu: '\u03bd', xi: '\u03be', omicron: '\u03bf', pi: '\u03c0',
  rho: '\u03c1', sigmaf: '\u03c2', sigma: '\u03c3', tau: '\u03c4',
  upsilon: '\u03c5', phi: '\u03c6', chi: '\u03c7', psi: '\u03c8',
  omega: '\u03c9',
  ensp: '\u2002', emsp: '\u2003', thinsp: '\u2009', zwnj: '\u200c',
  zwj: '\u200d', lrm: '\u200e', rlm: '\u200f',
  ndash: '\u2013', mdash: '\u2014', lsquo: '\u2018', rsquo: '\u2019',
  sbquo: '\u201a', ldquo: '\u201c', rdquo: '\u201d', bdquo: '\u201e',
  dagger: '\u2020', Dagger: '\u2021', bull: '\u2022', hellip: '\u2026',
  permil: '\u2030', prime: '\u2032', Prime: '\u2033',
  lsaquo: '\u2039', rsaquo: '\u203a', oline: '\u203e', frasl: '\u2044',
  euro: '\u20ac',
  image: '\u2111', weierp: '\u2118', real: '\u211c', trade: '\u2122',
  alefsym: '\u2135',
  larr: '\u2190', uarr: '\u2191', rarr: '\u2192', darr: '\u2193',
  harr: '\u2194', crarr: '\u21b5',
  lArr: '\u21d0', uArr: '\u21d1', rArr: '\u21d2', dArr: '\u21d3',
  hArr: '\u21d4',
  forall: '\u2200', part: '\u2202', exist: '\u2203', empty: '\u2205',
  nabla: '\u2207', isin: '\u2208', notin: '\u2209', ni: '\u220b',
  prod: '\u220f', sum: '\u2211', minus: '\u2212', lowast: '\u2217',
  radic: '\u221a', prop: '\u221d', infin: '\u221e', ang: '\u2220',
  and: '\u2227', or: '\u2228', cap: '\u2229', cup: '\u222a',
  int: '\u222b', there4: '\u2234', sim: '\u223c', cong: '\u2245',
  asymp: '\u2248', ne: '\u2260', equiv: '\u2261', le: '\u2264',
  ge: '\u2265', sub: '\u2282', sup: '\u2283', nsub: '\u2284',
  sube: '\u2286', supe: '\u2287', oplus: '\u2295', otimes: '\u2297',
  perp: '\u22a5', sdot: '\u22c5',
  lceil: '\u2308', rceil: '\u2309', lfloor: '\u230a', rfloor: '\u230b',
  lang: '\u2329', rang: '\u232a',
  loz: '\u25ca', spades: '\u2660', clubs: '\u2663', hearts: '\u2665',
  diams: '\u2666',
};

/** C1 controls the HTML parser maps to their Windows-1252 characters. */
const C1 = {
  0x80: 0x20ac, 0x82: 0x201a, 0x83: 0x0192, 0x84: 0x201e,
  0x85: 0x2026, 0x86: 0x2020, 0x87: 0x2021, 0x88: 0x02c6,
  0x89: 0x2030, 0x8a: 0x0160, 0x8b: 0x2039, 0x8c: 0x0152,
  0x8e: 0x017d, 0x91: 0x2018, 0x92: 0x2019, 0x93: 0x201c,
  0x94: 0x201d, 0x95: 0x2022, 0x96: 0x2013, 0x97: 0x2014,
  0x98: 0x02dc, 0x99: 0x2122, 0x9a: 0x0161, 0x9b: 0x203a,
  0x9c: 0x0153, 0x9e: 0x017e, 0x9f: 0x0178,
};

/**
 * Validate and map one numeric character reference value.
 * @param {number} cp
 * @returns {string}
 */
export function fromCodePoint(cp) {
  if (C1[cp] !== undefined) cp = C1[cp];
  if (cp === 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
    return '\ufffd';
  }
  return String.fromCodePoint(cp);
}

/**
 * Decode `&...;` character references in text or an attribute value.
 *
 * Only semicolon-terminated names are recognised; the historical
 * no-semicolon forms are intentionally not accepted because a bare `&`
 * followed by an ordinary word is far more common in generated text.
 *
 * @param {string} input
 * @returns {string}
 */
export function decodeEntities(input) {
  if (!input.includes('&')) return input;
  let out = '';
  let i = 0;
  while (i < input.length) {
    const amp = input.indexOf('&', i);
    if (amp < 0) {
      out += input.slice(i);
      break;
    }
    out += input.slice(i, amp);
    const end = entityEnd(input, amp + 1);
    if (end < 0) {
      out += '&';
      i = amp + 1;
      continue;
    }
    const body = input.slice(amp + 1, end);
    out += decodeReference(body);
    i = end + 1;
  }
  return out;
}

/**
 * Return the index of the terminating `;`, or -1 when the `&` does not start a
 * syntactically valid reference.
 * @param {string} input @param {number} start
 */
function entityEnd(input, start) {
  if (input[start] === '#') {
    let i = start + 1;
    const hex = input[i] === 'x' || input[i] === 'X';
    if (hex) i++;
    const first = i;
    while (i < input.length) {
      const c = input.charCodeAt(i);
      const digit = hex
        ? (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102)
        : (c >= 48 && c <= 57);
      if (!digit) break;
      i++;
    }
    if (i === first || input[i] !== ';') return -1;
    return i;
  }
  let i = start;
  while (i < input.length) {
    const c = input.codePointAt(i);
    if (!isNameChar(c)) break;
    i += c > 0xffff ? 2 : 1;
  }
  if (i === start || input[i] !== ';') return -1;
  return i;
}

/** @param {number} cp */
function isNameChar(cp) {
  return (cp >= 48 && cp <= 57) || (cp >= 65 && cp <= 90) ||
    (cp >= 97 && cp <= 122);
}

/**
 * @param {string} body characters between `&` and `;`
 * @returns {string}
 */
function decodeReference(body) {
  if (body[0] === '#') {
    const hex = body[1] === 'x' || body[1] === 'X';
    const digits = body.slice(hex ? 2 : 1);
    const cp = Number.parseInt(digits, hex ? 16 : 10);
    if (!Number.isFinite(cp)) return `&${body};`;
    return fromCodePoint(cp);
  }
  const value = NAMED[body];
  return value === undefined ? `&${body};` : value;
}

/** @param {string} name */
export function namedEntity(name) {
  return NAMED[name];
}

export const NAMED_ENTITIES = NAMED;
