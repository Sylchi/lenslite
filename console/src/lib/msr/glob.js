/**
 * Minimal glob matcher with Soong/Blueprint semantics:
 *   *   matches any run of characters except '/'
 *   **  matches any run of characters including '/'
 *   ?   matches a single character except '/'
 *   [..] character class
 *
 * Patterns are matched against paths relative to a base directory, using '/'
 * separators and no leading slash.
 */

/** @param {string} ch */
function esc(ch) {
  return /[.*+?^${}()|[\]\\]/.test(ch) ? `\\${ch}` : ch;
}

/**
 * @param {string} pattern
 * @returns {{ re: RegExp, literal: boolean }}
 */
export function compileGlob(pattern) {
  let out = '^';
  let i = 0;
  let literal = true;
  const n = pattern.length;

  while (i < n) {
    const c = pattern[i];

    if (c === '*') {
      literal = false;
      if (pattern[i + 1] === '*') {
        // "**/" may match zero directories.
        if (pattern[i + 2] === '/') {
          out += '(?:[^/]+/)*';
          i += 3;
        } else {
          out += '.*';
          i += 2;
        }
      } else {
        out += '[^/]*';
        i += 1;
      }
      continue;
    }

    if (c === '?') {
      literal = false;
      out += '[^/]';
      i += 1;
      continue;
    }

    if (c === '[') {
      const close = pattern.indexOf(']', i + 1);
      if (close !== -1) {
        literal = false;
        let body = pattern.slice(i + 1, close);
        if (body.startsWith('!')) body = `^${body.slice(1)}`;
        out += `[${body.replace(/\\/g, '\\\\')}]`;
        i = close + 1;
        continue;
      }
    }

    if (c === '\\' && i + 1 < n) {
      out += esc(pattern[i + 1]);
      i += 2;
      continue;
    }

    out += esc(c);
    i += 1;
  }

  out += '$';
  return { re: new RegExp(out), literal };
}

/**
 * @param {{ re: RegExp }} compiled
 * @param {string} path
 * @returns {boolean}
 */
export function globMatch(compiled, path) {
  return compiled.re.test(path);
}

/** @param {string} p */
export function hasWildcard(p) {
  return p.includes('*') || p.includes('?') || p.includes('[');
}
