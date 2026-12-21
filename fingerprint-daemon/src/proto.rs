//! Goodix MOC protocol framing (libfprint goodixmoc compatible).
//!
//! Every request/response is an 8-byte header (cmd0, cmd1, packagenum,
//! sequence, len incl. CRC32, CRC8, ~CRC8), the payload, then a little-endian
//! CRC32 over header + payload. Requests go to bulk OUT 0x01, responses arrive
//! on bulk IN 0x83. A response is either an ACK package (cmd0 = 0xAA, body =
//! result + acknowledged cmd0) followed by the data package, or the data
//! package alone.

pub const HEADER: usize = 8;
pub const CRC: usize = 4;
pub const MAX_PACKAGE: usize = 2048;

pub const CMD_ENROLL: u8 = 0xa0;
pub const CMD_ENROLL_INIT: u8 = 0xa1;
pub const CMD_CAPTURE: u8 = 0xa2;
pub const CMD_CHECK_DUPLICATE: u8 = 0xa3;
pub const CMD_COMMIT: u8 = 0xa4;
pub const CMD_IDENTIFY: u8 = 0xa5;
pub const CMD_GET_FINGER_LIST: u8 = 0xa6;
pub const CMD_DELETE_TEMPLATE: u8 = 0xa7;
pub const CMD_FINGER_MODE: u8 = 0xb0;
pub const CMD_UPDATE_CONFIG: u8 = 0xc0;
pub const CMD_GET_VERSION: u8 = 0xd0;
pub const CMD_PWR_BTN_SHIELD: u8 = 0xe0;

pub const CMD1_DEFAULT: u8 = 0x00;
pub const CMD1_DELETE_ALL: u8 = 0x01;
pub const CMD1_FINGER_UP: u8 = 0x02;
pub const CMD1_SHIELD_OFF: u8 = 0x00;
pub const CMD1_SHIELD_ON: u8 = 0x01;
pub const CMD1_CONFIG_FLASH: u8 = 0x01;

pub const RESULT_OK: u8 = 0x00;
pub const RESULT_FAILED: u8 = 0x80;
pub const RESULT_NO_SPACE: u8 = 0x8f;
pub const RESULT_NO_SUCH_ID: u8 = 0x9c;
pub const RESULT_FINGER_UP_TIMEOUT: u8 = 0xc7;

pub const RESPONSE_ACK: u8 = 0xaa;

/// Sensor configuration libfprint installs before using the sensor. Fixed by
/// the firmware; do not tune.
pub const SENSOR_CONFIG: [u8; 26] = [
    0x00, 0x00, 0x64, 0x50, 0x0f, 0x41, 0x08, 0x0a, 0x18, 0x00, 0x00, 0x23,
    0x00, 0x00, 0x01, 0x01, 0x00, 0x01, 0x01, 0x01, 0x01, 0x00, 0x01, 0x01,
    0x05, 0x05,
];

pub fn crc8(bytes: &[u8]) -> u8 {
    let mut crc: u32 = 0;
    for &b in bytes {
        crc ^= (b as u32) << 8;
        for _ in 0..8 {
            if crc & 0x8000 != 0 {
                crc ^= 0x1070 << 3;
            }
            crc <<= 1;
        }
    }
    crc >>= 8;
    (!crc & 0xff) as u8
}

pub fn crc32(bytes: &[u8]) -> u32 {
    let mut crc: u32 = 0xffff_ffff;
    for &b in bytes {
        crc ^= b as u32;
        for _ in 0..8 {
            crc = if crc & 1 != 0 { (crc >> 1) ^ 0xedb8_8320 } else { crc >> 1 };
        }
    }
    crc ^ 0xffff_ffff
}

pub fn build_package(cmd0: u8, cmd1: u8, payload: &[u8], sequence: u8) -> Vec<u8> {
    let total = HEADER + payload.len() + CRC;
    let mut out = vec![0u8; total];
    out[0] = cmd0;
    out[1] = cmd1;
    out[2] = 0; // packagenum
    out[3] = sequence;
    let len = (payload.len() + CRC) as u16;
    out[4] = (len & 0xff) as u8;
    out[5] = (len >> 8) as u8;
    out[6] = crc8(&out[..6]);
    out[7] = !out[6];
    out[HEADER..HEADER + payload.len()].copy_from_slice(payload);
    let sum = crc32(&out[..HEADER + payload.len()]);
    out[total - 4..].copy_from_slice(&sum.to_le_bytes());
    out
}

pub struct Package {
    pub cmd0: u8,
    pub cmd1: u8,
    pub payload: Vec<u8>,
}

pub fn parse_package(bytes: &[u8]) -> Result<Package, String> {
    if bytes.len() < HEADER + CRC {
        return Err("short package header".into());
    }
    if bytes[6] != !bytes[7] {
        return Err("package CRC8 complement mismatch".into());
    }
    if crc8(&bytes[..6]) != bytes[6] {
        return Err("package CRC8 mismatch".into());
    }
    let len = u16::from_le_bytes([bytes[4], bytes[5]]) as usize;
    if len < CRC {
        return Err("package length below CRC size".into());
    }
    if bytes.len() < HEADER + len {
        return Err("short package body".into());
    }
    let payload_end = HEADER + len - CRC;
    let expected = crc32(&bytes[..payload_end]);
    let actual = u32::from_le_bytes([
        bytes[payload_end],
        bytes[payload_end + 1],
        bytes[payload_end + 2],
        bytes[payload_end + 3],
    ]);
    if expected != actual {
        return Err("package CRC32 mismatch".into());
    }
    Ok(Package {
        cmd0: bytes[0],
        cmd1: bytes[1],
        payload: bytes[HEADER..payload_end].to_vec(),
    })
}

pub struct Version {
    pub format: [u8; 2],
    pub fw_type: String,
    pub fw_version: String,
    pub customer: String,
    pub mcu: String,
    pub sensor: String,
    pub algorithm: String,
    pub interface: String,
    pub protocol: String,
    pub flash: String,
}

fn field(body: &[u8], off: usize) -> String {
    let end = (off + 8).min(body.len());
    let mut s = String::new();
    for &b in &body[off.min(end)..end] {
        if b == 0 {
            break;
        }
        s.push(b as char);
    }
    s.trim().to_string()
}

pub fn parse_version(payload: &[u8]) -> Result<Version, String> {
    if payload.len() < 1 + 112 {
        return Err("short version record".into());
    }
    let body = &payload[1..1 + 112];
    Ok(Version {
        format: [body[0], body[1]],
        fw_type: field(body, 2),
        fw_version: field(body, 10),
        customer: field(body, 18),
        mcu: field(body, 26),
        sensor: field(body, 34),
        algorithm: field(body, 42),
        interface: field(body, 50),
        protocol: field(body, 58),
        flash: field(body, 66),
    })
}

pub struct Template {
    pub finger_index: u8,
    pub template_id: [u8; 32],
    pub user_id: String,
}

pub fn parse_template(bytes: &[u8]) -> Option<Template> {
    if bytes.len() < 69 || bytes[0] != 0x43 {
        return None;
    }
    let len = bytes[68] as usize;
    if 69 + len > bytes.len() {
        return None;
    }
    let mut template_id = [0u8; 32];
    template_id.copy_from_slice(&bytes[36..68]);
    let user_id: String = bytes[69..69 + len].iter().map(|&b| b as char).collect();
    Some(Template { finger_index: bytes[2], template_id, user_id })
}

pub fn parse_finger_list(payload: &[u8]) -> Result<(u8, Vec<Template>), String> {
    if payload.len() < 2 {
        return Err("short finger list".into());
    }
    let result = payload[0];
    if result != RESULT_OK {
        return Err(format!("finger list failed: 0x{:02x}", result));
    }
    let count = payload[1] as usize;
    let mut off = 2usize;
    let mut out = Vec::new();
    for _ in 0..count {
        if off + 2 > payload.len() {
            break;
        }
        let len = u16::from_le_bytes([payload[off], payload[off + 1]]) as usize;
        off += 2;
        if off + len > payload.len() {
            break;
        }
        if let Some(t) = parse_template(&payload[off..off + len]) {
            out.push(t);
        }
        off += len;
    }
    Ok((result, out))
}

pub struct Identify {
    pub match_: bool,
    pub result: u8,
    pub reject_detail: u16,
    pub score: u32,
    pub study: u8,
    pub template: Option<Template>,
}

pub fn parse_identify(payload: &[u8]) -> Identify {
    if payload.is_empty() {
        return Identify { match_: false, result: 0xff, reject_detail: 0, score: 0, study: 0, template: None };
    }
    let result = payload[0];
    if result != RESULT_OK || payload.len() < 10 {
        return Identify { match_: false, result, reject_detail: 0, score: 0, study: 0, template: None };
    }
    let reject_detail = u16::from_le_bytes([payload[1], payload[2]]);
    let score = u32::from_le_bytes([payload[3], payload[4], payload[5], payload[6]]);
    let study = payload[7];
    let size = u16::from_le_bytes([payload[8], payload[9]]) as usize;
    let template = if 10 + size <= payload.len() {
        parse_template(&payload[10..10 + size])
    } else {
        None
    };
    Identify { match_: true, result, reject_detail, score, study, template }
}

/// Commit/delete payload: u16 length (70 + uid len) followed by the template
/// record and the user id ("name<US>email").
pub fn build_finger_template(template_id: &[u8; 32], user_id: &str) -> Vec<u8> {
    let uid: Vec<u8> = user_id.bytes().take(63).collect();
    let len = 70 + uid.len();
    let mut out = vec![0u8; 2 + len];
    out[0] = (len & 0xff) as u8;
    out[1] = (len >> 8) as u8;
    out[2] = 0x43;
    out[3] = 1;
    out[4] = 1;
    let mut off = 5usize;
    off += 32; // account id (zero)
    out[off..off + 32].copy_from_slice(template_id);
    off += 32;
    out[off] = uid.len() as u8;
    off += 1;
    out[off..off + uid.len()].copy_from_slice(&uid);
    off += uid.len();
    out[off] = 0;
    out
}

/// Sensor config blob (128 bytes): 26-byte config + zero reserved, reserved[0]
/// = 1, CRC32 over the first 124 bytes.
pub fn build_sensor_config(max_enroll_stages: u8) -> [u8; 128] {
    let mut cfg = [0u8; 128];
    cfg[..26].copy_from_slice(&SENSOR_CONFIG);
    cfg[6] = max_enroll_stages;
    cfg[26] = 1;
    let sum = crc32(&cfg[..124]);
    cfg[124..128].copy_from_slice(&sum.to_le_bytes());
    cfg
}

pub fn hex(bytes: &[u8]) -> String {
    const DIGITS: &[u8; 16] = b"0123456789abcdef";
    let mut s = String::with_capacity(bytes.len() * 2);
    for &b in bytes {
        s.push(DIGITS[(b >> 4) as usize] as char);
        s.push(DIGITS[(b & 15) as usize] as char);
    }
    s
}
