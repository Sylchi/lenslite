//! Tiny JSON helpers for the line-delimited request/response protocol. The
//! daemon only ever parses flat objects with string/number values, so a full
//! JSON DOM would be dead weight in the WASM image.

pub fn escape(s: &str) -> String {
    let mut out = String::with_capacity(s.len() + 2);
    for c in s.chars() {
        match c {
            '"' => out.push_str("\\\""),
            '\\' => out.push_str("\\\\"),
            '\n' => out.push_str("\\n"),
            '\r' => out.push_str("\\r"),
            '\t' => out.push_str("\\t"),
            c if (c as u32) < 0x20 => out.push_str(&format!("\\u{:04x}", c as u32)),
            c => out.push(c),
        }
    }
    out
}

/// Find the value start after `"key"` + optional spaces + ':'.
fn value_start(line: &str, key: &str) -> Option<usize> {
    let needle = format!("\"{}\"", key);
    let mut from = 0usize;
    while let Some(pos) = line[from..].find(&needle) {
        let mut i = from + pos + needle.len();
        let rest = &line[i..];
        let trimmed = rest.trim_start();
        if trimmed.starts_with(':') {
            i += rest.len() - trimmed.len() + 1;
            let after = line[i..].trim_start();
            return Some(i + (line[i..].len() - after.len()));
        }
        from = from + pos + needle.len();
    }
    None
}

pub fn get_string(line: &str, key: &str) -> Option<String> {
    let start = value_start(line, key)?;
    let bytes = line.as_bytes();
    if bytes.get(start) != Some(&b'"') {
        return None;
    }
    let mut out = String::new();
    let mut i = start + 1;
    while i < bytes.len() {
        let b = bytes[i];
        if b == b'"' {
            return Some(out);
        }
        if b == b'\\' {
            i += 1;
            if i >= bytes.len() {
                break;
            }
            match bytes[i] {
                b'n' => out.push('\n'),
                b'r' => out.push('\r'),
                b't' => out.push('\t'),
                b'b' => out.push('\u{8}'),
                b'f' => out.push('\u{c}'),
                b'u' => {
                    if i + 4 < bytes.len() {
                        if let Ok(hex) = std::str::from_utf8(&bytes[i + 1..i + 5]) {
                            if let Ok(code) = u32::from_str_radix(hex, 16) {
                                if let Some(c) = char::from_u32(code) {
                                    out.push(c);
                                }
                            }
                        }
                        i += 4;
                    }
                }
                other => out.push(other as char),
            }
        } else {
            // Copy one UTF-8 scalar verbatim.
            let ch_len = utf8_len(b);
            if i + ch_len <= bytes.len() {
                if let Ok(s) = std::str::from_utf8(&bytes[i..i + ch_len]) {
                    out.push_str(s);
                }
                i += ch_len;
                continue;
            }
        }
        i += 1;
    }
    None
}

fn utf8_len(b: u8) -> usize {
    if b < 0x80 {
        1
    } else if b >> 5 == 0b110 {
        2
    } else if b >> 4 == 0b1110 {
        3
    } else if b >> 3 == 0b11110 {
        4
    } else {
        1
    }
}

pub fn get_i64(line: &str, key: &str) -> Option<i64> {
    let start = value_start(line, key)?;
    let bytes = line.as_bytes();
    let mut end = start;
    if bytes.get(end) == Some(&b'-') {
        end += 1;
    }
    while end < bytes.len() && bytes[end].is_ascii_digit() {
        end += 1;
    }
    if end == start {
        return None;
    }
    line[start..end].parse::<i64>().ok()
}
