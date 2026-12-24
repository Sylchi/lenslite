//! Vision fingerprint daemon (WASI Preview 1).
//!
//! Speaks a newline-delimited JSON protocol on stdin/stdout and drives a
//! Goodix MOC fingerprint reader through the `lens` host USB capability. The
//! module is signed as a WASI image and runs as a pod inside the cluster; the
//! browser tab only vouches for the WebUSB bulk transfers, every protocol
//! byte, checksum and state machine lives in here.

mod json;
mod proto;

use proto::{
    build_finger_template, build_package, build_sensor_config, hex, parse_finger_list,
    parse_identify, parse_package, parse_version, Package, Template, Version, CMD1_CONFIG_FLASH,
    CMD1_DEFAULT, CMD1_DELETE_ALL, CMD1_FINGER_UP, CMD1_SHIELD_OFF, CMD1_SHIELD_ON,
    CMD_CAPTURE, CMD_CHECK_DUPLICATE, CMD_COMMIT, CMD_DELETE_TEMPLATE, CMD_ENROLL, CMD_ENROLL_INIT,
    CMD_FINGER_MODE, CMD_GET_FINGER_LIST, CMD_GET_VERSION, CMD_IDENTIFY, CMD_PWR_BTN_SHIELD,
    CMD_UPDATE_CONFIG, RESPONSE_ACK, RESULT_OK, SENSOR_CONFIG,
};
use std::io::{BufRead, Write};
use std::time::{Duration, Instant};

const VERSION: &str = env!("CARGO_PKG_VERSION");

#[used]
#[link_section = "lens.manifest"]
static LENS_MANIFEST: [u8; include_bytes!("../manifest.json").len()] = *include_bytes!("../manifest.json");
const EP_OUT: u32 = 0x01;
const EP_IN: u32 = 0x03;

/// Match libfprint's ACK_TIMEOUT (2s). Data commands get a slightly longer
/// budget than libfprint's 5s because WebUSB transfers cross two runtimes.
const ACK_TIMEOUT_MS: u32 = 2000;
const DATA_TIMEOUT_MS: u32 = 8000;
/// FINGER_MODE(SET_FINGER_UP) blocks until the finger lifts or the firmware
/// returns 0xc7 after ~5s. Each command must wait longer than that firmware
/// timeout so we always get a clean response we can retry from.
const FINGER_UP_DATA_TIMEOUT_MS: u32 = 9000;
const FINGER_UP_BUDGET_MS: u64 = 7000;

#[link(wasm_import_module = "lens")]
extern "C" {
    fn usb_list(ptr: *mut u8, cap: u32) -> i32;
    fn usb_open(index: i32) -> i32;
    fn usb_close(handle: i32) -> i32;
    fn usb_reset(handle: i32) -> i32;
    fn usb_release(handle: i32) -> i32;
    fn usb_bulk_out(handle: i32, ep: u32, ptr: *const u8, len: u32) -> i32;
    fn usb_bulk_in(handle: i32, ep: u32, ptr: *mut u8, cap: u32, timeout_ms: u32) -> i32;
    fn usb_last_error(ptr: *mut u8, cap: u32) -> i32;
    fn host_log(ptr: *const u8, len: u32);
}

fn log(msg: &str) {
    unsafe { host_log(msg.as_ptr(), msg.len() as u32) };
}

fn last_usb_error() -> String {
    let mut buf = vec![0u8; 512];
    let n = unsafe { usb_last_error(buf.as_mut_ptr(), buf.len() as u32) };
    if n <= 0 {
        return "unknown usb error".to_string();
    }
    String::from_utf8_lossy(&buf[..(n as usize).min(buf.len())]).into_owned()
}

fn usb_list_json() -> String {
    let mut buf = vec![0u8; 8192];
    let n = unsafe { usb_list(buf.as_mut_ptr(), buf.len() as u32) };
    if n < 0 {
        return "[]".to_string();
    }
    String::from_utf8_lossy(&buf[..(n as usize).min(buf.len())]).into_owned()
}

#[derive(Debug)]
struct Failure {
    code: String,
    message: String,
}

impl Failure {
    fn new(code: &str, message: impl Into<String>) -> Self {
        Failure { code: code.to_string(), message: message.into() }
    }
}

struct EnrollState {
    tid: [u8; 32],
    stage: u8,
    user_id: String,
    /// Update succeeded/retried and libfprint's WAIT_FINGER_UP state is due
    /// before the next capture. Persisting this lets a slow finger lift return
    /// a retry to the UI instead of killing an in-progress enrollment.
    awaiting_up: bool,
}

struct Device {
    handle: i32,
    dirty: bool,
    seq: u8,
    max_prints: u8,
    max_stages: u8,
    version: Version,
    templates: Vec<Template>,
    /// Templates the reader returned that failed decoding, for diagnostics.
    list_issues: Vec<String>,
    /// Hex of the last GET_FINGER_LIST payload (capped), for diagnostics.
    list_raw: String,
    enroll: Option<EnrollState>,
}

impl Drop for Device {
    fn drop(&mut self) {
        unsafe {
            if !self.dirty {
                let _ = usb_release(self.handle);
            } else {
                let _ = usb_reset(self.handle);
            }
            let _ = usb_close(self.handle);
        }
    }
}

fn default_version() -> Version {
    Version {
        format: [0, 0],
        fw_type: String::new(),
        fw_version: String::new(),
        customer: String::new(),
        mcu: String::new(),
        sensor: String::new(),
        algorithm: String::new(),
        interface: String::new(),
        protocol: String::new(),
        flash: String::new(),
    }
}

fn recv_package(dev: &mut Device, timeout_ms: u32) -> Result<Option<Package>, Failure> {
    let mut buf = vec![0u8; proto::MAX_PACKAGE];
    let deadline = Instant::now() + Duration::from_millis(timeout_ms.max(1) as u64);
    loop {
        let remaining = deadline.saturating_duration_since(Instant::now()).as_millis() as u32;
        if remaining == 0 {
            return Ok(None);
        }
        let n = unsafe {
            usb_bulk_in(dev.handle, EP_IN, buf.as_mut_ptr(), buf.len() as u32, remaining.max(1))
        };
        if n < 0 {
            dev.dirty = true;
            return Err(Failure::new("usb_error", last_usb_error()));
        }
        if n == 0 {
            // Like libfprint, skip zero-length packets and keep waiting inside
            // the deadline. The host bridge also returns 0 when its wait
            // expires (leaving an abandoned WebUSB transfer pending), so treat
            // a 0 near the deadline as the timeout rather than re-submitting.
            if Instant::now() + Duration::from_millis(50) >= deadline {
                return Ok(None);
            }
            continue;
        }
        let pkg = parse_package(&buf[..n as usize]).map_err(|e| Failure::new("protocol", e))?;
        return Ok(Some(pkg));
    }
}

fn xfer(
    dev: &mut Device,
    cmd0: u8,
    cmd1: u8,
    payload: &[u8],
    ack_timeout_ms: u32,
    data_timeout_ms: u32,
) -> Result<Package, Failure> {
    let pkt = build_package(cmd0, cmd1, payload, dev.seq);
    dev.seq = dev.seq.wrapping_add(1);
    let sent = unsafe { usb_bulk_out(dev.handle, EP_OUT, pkt.as_ptr(), pkt.len() as u32) };
    if sent < 0 || sent as usize != pkt.len() {
        dev.dirty = true;
        return Err(Failure::new(
            "usb_error",
            format!("bulk OUT failed: {} (sent {}/{} bytes)", last_usb_error(), sent, pkt.len()),
        ));
    }
    let mut acks = 0;
    let mut timeout = ack_timeout_ms;
    loop {
        let pkg = match recv_package(dev, timeout) {
            Ok(Some(p)) => p,
            Ok(None) => {
                dev.dirty = true;
                if acks == 0 {
                    return Err(Failure::new("timeout", "device did not acknowledge the command"));
                }
                return Err(Failure::new("timeout", "device did not return a response"));
            }
            Err(f) => {
                dev.dirty = true;
                return Err(f);
            }
        };
        if pkg.cmd0 == RESPONSE_ACK {
            if pkg.payload.len() < 2 || pkg.payload[1] != cmd0 {
                dev.dirty = true;
                return Err(Failure::new("protocol", "unexpected ACK command"));
            }
            acks += 1;
            if acks > 4 {
                dev.dirty = true;
                return Err(Failure::new("protocol", "too many ACK packages"));
            }
            timeout = data_timeout_ms;
            continue;
        }
        // libfprint only matches the response command byte `cmd0`; firmware
        // does not reliably echo a non-default cmd1 (e.g. SET_FINGER_UP).
        if pkg.cmd0 != cmd0 {
            dev.dirty = true;
            return Err(Failure::new(
                "protocol",
                format!(
                    "unexpected response 0x{:02x}/0x{:02x} (wanted 0x{:02x}/0x{:02x})",
                    pkg.cmd0, pkg.cmd1, cmd0, cmd1
                ),
            ));
        }
        return Ok(pkg);
    }
}

#[derive(Debug, PartialEq)]
enum UpdateOutcome {
    Advance,
    Overlap,
    Rollback,
}

/// Classify a MOC_CMD0_ENROLL response exactly like libfprint's
/// `fp_enroll_update_cb`: overlap first, then rollback (result >= 0x80 or the
/// legacy 0x73 code), otherwise advance the stage.
fn classify_enroll_update(result: u8, payload: &[u8]) -> Result<UpdateOutcome, String> {
    if payload.len() < 3 {
        return Err(format!(
            "short enroll update response ({} bytes, raw {})",
            payload.len(),
            hex(payload)
        ));
    }
    let preoverlay = payload[2];
    if preoverlay > SENSOR_CONFIG[3] {
        Ok(UpdateOutcome::Overlap)
    } else if result >= 0x80 || result == 0x73 {
        Ok(UpdateOutcome::Rollback)
    } else {
        Ok(UpdateOutcome::Advance)
    }
}

/// Wait for the enrolled finger to lift, matching libfprint's WAIT_FINGER_UP
/// state. Returns Ok(true) when lifted, Ok(false) if the caller's short budget
/// expired while the finger is still down (session stays alive), or Err when
/// the sensor/USB link failed. Each request gets a fixed timeout larger than
/// the firmware's ~5s 0xc7 response so we never launch a transfer that our own
/// deadline cuts off mid-flight.
fn wait_finger_up(dev: &mut Device, budget_ms: u64) -> Result<bool, Failure> {
    let started = Instant::now();
    loop {
        if started.elapsed().as_millis() as u64 >= budget_ms {
            return Ok(false);
        }
        let pkg = xfer(
            dev,
            CMD_FINGER_MODE,
            CMD1_FINGER_UP,
            &[0],
            ACK_TIMEOUT_MS,
            FINGER_UP_DATA_TIMEOUT_MS,
        )?;
        let r = result_of(&pkg);
        if r == RESULT_OK {
            return Ok(true);
        }
        if r == proto::RESULT_FINGER_UP_TIMEOUT {
            // Firmware watched for ~5s and the finger is still down; reissue.
            log("finger mode: finger still down, waiting");
            continue;
        }
        return Err(Failure::new(
            "protocol",
            format!("switch finger mode failed: 0x{:02x}", r),
        ));
    }
}

fn result_of(pkg: &Package) -> u8 {
    pkg.payload.first().copied().unwrap_or(0xff)
}

fn open_device() -> Result<Device, Failure> {
    let handle = unsafe { usb_open(0) };
    if handle < 0 {
        let msg = last_usb_error();
        let code = if msg.contains("permission") || msg.contains("No device") { "usb_permission" } else { "usb_error" };
        return Err(Failure::new(code, msg));
    }
    let mut dev = Device {
        handle,
        dirty: false,
        seq: 0,
        max_prints: 20,
        max_stages: 12,
        version: default_version(),
        templates: Vec::new(),
        list_issues: Vec::new(),
        list_raw: String::new(),
        enroll: None,
    };
    // Goodix MOC needs a USB reset before the first command, like libfprint.
    let reset = unsafe { usb_reset(handle) };
    if reset < 0 {
        dev.dirty = true;
        return Err(Failure::new("usb_error", format!("usb reset failed: {}", last_usb_error())));
    }
    init_device(&mut dev)?;
    log("device initialised");
    Ok(dev)
}

fn init_device(dev: &mut Device) -> Result<(), Failure> {
    let vp = xfer(dev, CMD_GET_VERSION, CMD1_DEFAULT, &[0], ACK_TIMEOUT_MS, DATA_TIMEOUT_MS)?;
    let version = parse_version(&vp.payload).map_err(|e| Failure::new("protocol", e))?;
    if version.fw_type != "APP" {
        return Err(Failure::new(
            "firmware",
            format!("unsupported firmware type '{}' (update with fwupd)", version.fw_type),
        ));
    }
    let cfg = build_sensor_config(dev.max_stages);
    let cp = xfer(dev, CMD_UPDATE_CONFIG, CMD1_CONFIG_FLASH, &cfg, ACK_TIMEOUT_MS, DATA_TIMEOUT_MS)?;
    if cp.payload.len() >= 3 && cp.payload[2] > 0 {
        dev.max_prints = cp.payload[2];
    }
    dev.version = version;
    refresh_list(dev)?;
    Ok(())
}

fn refresh_list(dev: &mut Device) -> Result<(), Failure> {
    let lp = xfer(dev, CMD_GET_FINGER_LIST, CMD1_DEFAULT, &[0], ACK_TIMEOUT_MS, DATA_TIMEOUT_MS)?;
    let list = parse_finger_list(&lp.payload)
        .map_err(|e| Failure::new("protocol", format!("finger list: {}", e)))?;
    let count = lp.payload.get(1).copied().unwrap_or(0);
    dev.templates = list.templates;
    dev.list_issues = list.issues;
    dev.list_raw = list.raw;
    log(&format!(
        "finger list: reader reports {} record(s), decoded {}{}",
        count,
        dev.templates.len(),
        if dev.list_issues.is_empty() { String::new() } else { format!(", {} invalid", dev.list_issues.len()) }
    ));
    for issue in &dev.list_issues {
        log(&format!("finger list issue: {}", issue));
    }
    if dev.templates.is_empty() && dev.list_issues.is_empty() {
        log(&format!("finger list raw: {}", dev.list_raw));
    }
    Ok(())
}

fn list_issues_json(issues: &[String]) -> String {
    let items: Vec<String> = issues
        .iter()
        .map(|i| format!("\"{}\"", json::escape(i)))
        .collect();
    format!("[{}]", items.join(","))
}

fn ensure_device(state: &mut Option<Device>) -> Result<&mut Device, Failure> {
    if let Some(dev) = state.as_ref() {
        if dev.dirty {
            *state = None;
        }
    }
    if state.is_none() {
        *state = Some(open_device()?);
    }
    Ok(state.as_mut().unwrap())
}

fn shield(dev: &mut Device, on: bool) {
    if dev.dirty {
        return;
    }
    let cmd1 = if on { CMD1_SHIELD_ON } else { CMD1_SHIELD_OFF };
    if xfer(dev, CMD_PWR_BTN_SHIELD, cmd1, &[], ACK_TIMEOUT_MS, DATA_TIMEOUT_MS).is_err() {
        // Best-effort power button shield; a failure here must not mask the
        // real operation's result.
    }
}

fn split_user_id(uid: &str) -> (String, String) {
    match uid.find('\u{1f}') {
        Some(i) => (uid[..i].to_string(), uid[i + 1..].to_string()),
        None => (uid.to_string(), String::new()),
    }
}

fn template_json(t: &Template) -> String {
    let (name, email) = split_user_id(&t.user_id);
    format!(
        "{{\"fingerIndex\":{},\"templateId\":\"{}\",\"userId\":\"{}\",\"name\":\"{}\",\"email\":\"{}\"}}",
        t.finger_index,
        hex(&t.template_id),
        json::escape(&t.user_id),
        json::escape(&name),
        json::escape(&email)
    )
}

fn templates_json(list: &[Template]) -> String {
    let items: Vec<String> = list.iter().map(template_json).collect();
    format!("[{}]", items.join(","))
}

fn version_json(v: &Version) -> String {
    format!(
        "{{\"format\":[{},{}],\"fwType\":\"{}\",\"fwVersion\":\"{}\",\"customer\":\"{}\",\"mcu\":\"{}\",\"sensor\":\"{}\",\"algorithm\":\"{}\",\"interface\":\"{}\",\"protocol\":\"{}\",\"flash\":\"{}\"}}",
        v.format[0], v.format[1], json::escape(&v.fw_type), json::escape(&v.fw_version),
        json::escape(&v.customer), json::escape(&v.mcu), json::escape(&v.sensor),
        json::escape(&v.algorithm), json::escape(&v.interface), json::escape(&v.protocol),
        json::escape(&v.flash)
    )
}

fn ok_body(id: Option<i64>, fields: &str) -> String {
    let idpart = match id {
        Some(n) => format!("\"id\":{},", n),
        None => String::new(),
    };
    if fields.is_empty() {
        format!("{{{}\"ok\":true}}", idpart)
    } else {
        format!("{{{}\"ok\":true,{}}}", idpart, fields)
    }
}

fn err_body(id: Option<i64>, f: &Failure) -> String {
    let idpart = match id {
        Some(n) => format!("\"id\":{},", n),
        None => String::new(),
    };
    format!(
        "{{{}\"ok\":false,\"code\":\"{}\",\"error\":\"{}\"}}",
        idpart,
        json::escape(&f.code),
        json::escape(&f.message)
    )
}

fn op_info(state: &mut Option<Device>, id: Option<i64>) -> String {
    let mut usb = usb_list_json();
    if usb.trim().is_empty() {
        usb = "[]".to_string();
    }
    match ensure_device(state) {
        Ok(dev) => {
            let diag = if dev.list_issues.is_empty() && !dev.templates.is_empty() {
                String::new()
            } else {
                format!(",\"listRaw\":\"{}\"", dev.list_raw)
            };
            let fields = format!(
                "\"op\":\"info\",\"version\":{},\"device\":{{\"maxPrints\":{},\"maxEnrollStages\":{}}},\"templates\":{},\"listIssues\":{}{},\"usb\":{}",
                version_json(&dev.version),
                dev.max_prints,
                dev.max_stages,
                templates_json(&dev.templates),
                list_issues_json(&dev.list_issues),
                diag,
                usb
            );
            ok_body(id, &fields)
        }
        Err(f) => {
            let idpart = match id {
                Some(n) => format!("\"id\":{},", n),
                None => String::new(),
            };
            format!(
                "{{{}\"ok\":false,\"code\":\"{}\",\"error\":\"{}\",\"op\":\"info\",\"usb\":{}}}",
                idpart,
                json::escape(&f.code),
                json::escape(&f.message),
                usb
            )
        }
    }
}

fn op_list(state: &mut Option<Device>, id: Option<i64>) -> String {
    match ensure_device(state) {
        Ok(dev) => match refresh_list(dev) {
            Ok(()) => ok_body(
                id,
                &format!(
                    "\"op\":\"list\",\"templates\":{},\"maxPrints\":{},\"listIssues\":{},\"listRaw\":\"{}\"",
                    templates_json(&dev.templates),
                    dev.max_prints,
                    list_issues_json(&dev.list_issues),
                    dev.list_raw
                ),
            ),
            Err(f) => err_body(id, &f),
        },
        Err(f) => err_body(id, &f),
    }
}

fn op_identify(state: &mut Option<Device>, id: Option<i64>, timeout_ms: u32, expected: Option<&str>) -> String {
    let dev = match ensure_device(state) {
        Ok(d) => d,
        Err(f) => return err_body(id, &f),
    };
    if let Err(f) = shield_checked(dev, true) {
        return err_body(id, &f);
    }
    let started = Instant::now();
    let cap = xfer(
        dev,
        CMD_CAPTURE,
        CMD1_DEFAULT,
        &[1, SENSOR_CONFIG[10], SENSOR_CONFIG[11]],
        ACK_TIMEOUT_MS,
        timeout_ms.max(1000),
    );
    let cap = match cap {
        Ok(p) => p,
        Err(f) => {
            if f.code == "timeout" {
                // The host cancelled the pending bulk IN; it is now dirty and
                // the next request re-opens/re-initialises the reader.
                dev.dirty = true;
                return err_body(id, &Failure::new("no_finger", "no finger detected before the timeout"));
            }
            let _ = shield_best_effort(dev, false);
            return err_body(id, &f);
        }
    };
    let result = result_of(&cap);
    if result >= 0x80 {
        let _ = shield_best_effort(dev, false);
        if result == proto::RESULT_FINGER_UP_TIMEOUT {
            return err_body(id, &Failure::new("no_finger", "no finger detected"));
        }
        return err_body(id, &Failure::new("capture", format!("capture failed: 0x{:02x}", result)));
    }
    let quality = cap.payload.get(1).copied().unwrap_or(0);
    let coverage = cap.payload.get(2).copied().unwrap_or(0);
    if quality == 0 {
        let _ = shield_best_effort(dev, false);
        return err_body(id, &Failure::new("no_finger", "no finger detected"));
    }
    if coverage < 35 {
        let _ = shield_best_effort(dev, false);
        return err_body(
            id,
            &Failure::new("poor_coverage", format!("center your finger (coverage {} < 35)", coverage)),
        );
    }
    let idp = match xfer(dev, CMD_IDENTIFY, CMD1_DEFAULT, &[0u8; 32], ACK_TIMEOUT_MS, DATA_TIMEOUT_MS) {
        Ok(p) => p,
        Err(f) => {
            let _ = shield_best_effort(dev, false);
            return err_body(id, &f);
        }
    };
    let parsed = parse_identify(&idp.payload);
    let _ = shield_best_effort(dev, false);
    let elapsed = started.elapsed().as_millis() as u64;
    if parsed.match_ {
        if let Some(t) = parsed.template {
            let (name, email) = split_user_id(&t.user_id);
            let expected_match = expected.map(|e| e == t.user_id);
            let mut fields = format!(
                "\"op\":\"identify\",\"match\":true,\"score\":{},\"study\":{},\"rejectDetail\":{},\"fingerIndex\":{},\"templateId\":\"{}\",\"userId\":\"{}\",\"name\":\"{}\",\"email\":\"{}\",\"quality\":{},\"coverage\":{},\"elapsedMs\":{}",
                parsed.score,
                parsed.study,
                parsed.reject_detail,
                t.finger_index,
                hex(&t.template_id),
                json::escape(&t.user_id),
                json::escape(&name),
                json::escape(&email),
                quality,
                coverage,
                elapsed
            );
            if let Some(m) = expected_match {
                fields.push_str(&format!(",\"expectedMatch\":{}", m));
            }
            return ok_body(id, &fields);
        }
        return err_body(
            id,
            &Failure::new(
                "protocol",
                format!(
                    "reader matched a stored finger but its template record is malformed: {}",
                    parsed.template_error.unwrap_or_else(|| "missing template record".to_string())
                ),
            ),
        );
    }
    ok_body(
        id,
        &format!(
            "\"op\":\"identify\",\"match\":false,\"result\":{},\"quality\":{},\"coverage\":{},\"elapsedMs\":{}",
            parsed.result, quality, coverage, elapsed
        ),
    )
}

fn shield_checked(dev: &mut Device, on: bool) -> Result<(), Failure> {
    let cmd1 = if on { CMD1_SHIELD_ON } else { CMD1_SHIELD_OFF };
    let pkg = xfer(dev, CMD_PWR_BTN_SHIELD, cmd1, &[], ACK_TIMEOUT_MS, DATA_TIMEOUT_MS)?;
    let r = result_of(&pkg);
    if r >= 0x80 {
        return Err(Failure::new(
            "shield",
            format!(
                "power button shield {} failed: 0x{:02x}",
                if on { "on" } else { "off" },
                r
            ),
        ));
    }
    Ok(())
}

fn shield_best_effort(dev: &mut Device, on: bool) -> Result<(), Failure> {
    if dev.dirty {
        return Ok(());
    }
    shield_checked(dev, on)
}

fn op_enroll_begin(state: &mut Option<Device>, id: Option<i64>) -> String {
    let dev = match ensure_device(state) {
        Ok(d) => d,
        Err(f) => return err_body(id, &f),
    };
    // libfprint order: PWR_BTN_SHIELD_ON -> GET_FINGER_LIST -> ENROLL_INIT.
    if let Err(f) = shield_checked(dev, true) {
        return err_body(id, &f);
    }
    if let Err(f) = refresh_list(dev) {
        let _ = shield_best_effort(dev, false);
        return err_body(id, &f);
    }
    if dev.templates.len() >= dev.max_prints as usize {
        let _ = shield_best_effort(dev, false);
        return err_body(id, &Failure::new("full", "fingerprint storage is full"));
    }
    let init = match xfer(dev, CMD_ENROLL_INIT, CMD1_DEFAULT, &[0], ACK_TIMEOUT_MS, DATA_TIMEOUT_MS) {
        Ok(p) => p,
        Err(f) => {
            let _ = shield_best_effort(dev, false);
            return err_body(id, &f);
        }
    };
    if result_of(&init) != RESULT_OK || init.payload.len() < 33 {
        let r = result_of(&init);
        let _ = shield_best_effort(dev, false);
        return err_body(id, &Failure::new("enroll", format!("enroll init failed: 0x{:02x}", r)));
    }
    let mut tid = [0u8; 32];
    tid.copy_from_slice(&init.payload[1..33]);
    dev.enroll = Some(EnrollState {
        tid,
        stage: 0,
        user_id: String::new(),
        awaiting_up: false,
    });
    log(&format!(
        "enroll begin: template {} stages {} max prints {}",
        hex(&tid),
        dev.max_stages,
        dev.max_prints
    ));
    ok_body(
        id,
        &format!(
            "\"op\":\"enroll_begin\",\"templateId\":\"{}\",\"stages\":{}",
            hex(&tid),
            dev.max_stages
        ),
    )
}

fn op_enroll_capture(state: &mut Option<Device>, id: Option<i64>, timeout_ms: u32) -> String {
    let dev = match ensure_device(state) {
        Ok(d) => d,
        Err(f) => return err_body(id, &f),
    };
    if dev.enroll.is_none() {
        return err_body(id, &Failure::new("no_enrollment", "call enroll_begin first"));
    }
    let stage_before = dev.enroll.as_ref().unwrap().stage;
    // libfprint's WAIT_FINGER_UP state precedes the next CAPTURE. Waiting here
    // instead of only inline means a slow lift returns "lift" to the UI and
    // keeps the enrollment session alive.
    if dev.enroll.as_ref().unwrap().awaiting_up {
        match wait_finger_up(dev, FINGER_UP_BUDGET_MS) {
            Ok(true) => {
                if let Some(e) = dev.enroll.as_mut() {
                    e.awaiting_up = false;
                }
            }
            Ok(false) => {
                return ok_body(
                    id,
                    &format!(
                        "\"op\":\"enroll_capture\",\"retry\":true,\"reason\":\"lift\",\"stage\":{},\"stages\":{}",
                        stage_before, dev.max_stages
                    ),
                );
            }
            Err(f) => {
                dev.enroll = None;
                if f.code == "timeout" {
                    return err_body(
                        id,
                        &Failure::new("no_finger", "finger did not lift before the timeout"),
                    );
                }
                let _ = shield_best_effort(dev, false);
                return err_body(id, &f);
            }
        }
    }
    let cap = match xfer(
        dev,
        CMD_CAPTURE,
        CMD1_DEFAULT,
        &[0, SENSOR_CONFIG[4], SENSOR_CONFIG[5]],
        ACK_TIMEOUT_MS,
        timeout_ms.max(1000),
    ) {
        Ok(p) => p,
        Err(f) => {
            if f.code == "timeout" {
                // The host-side transfer is still pending until reset; we must
                // drop/reset the device and restart enrollment.
                dev.dirty = true;
                dev.enroll = None;
                return err_body(id, &Failure::new("no_finger", "no finger detected before the timeout"));
            }
            let _ = shield_best_effort(dev, false);
            dev.enroll = None;
            return err_body(id, &f);
        }
    };
    let result = result_of(&cap);
    let quality = cap.payload.get(1).copied().unwrap_or(0);
    let coverage = cap.payload.get(2).copied().unwrap_or(0);
    if result >= 0x80 || quality < SENSOR_CONFIG[4] || coverage < SENSOR_CONFIG[5] {
        let reason = if result >= 0x80 {
            "capture"
        } else if quality < SENSOR_CONFIG[4] {
            "quality"
        } else {
            "coverage"
        };
        // Return to a clean lifted-finger state before the next attempt.
        if let Some(e) = dev.enroll.as_mut() {
            e.awaiting_up = true;
        }
        log(&format!(
            "enroll stage {}/{}: capture rejected reason {} result=0x{:02x} q={} cov={}",
            stage_before + 1,
            dev.max_stages,
            reason,
            result,
            quality,
            coverage
        ));
        return ok_body(
            id,
            &format!(
                "\"op\":\"enroll_capture\",\"retry\":true,\"reason\":\"{}\",\"quality\":{},\"coverage\":{},\"result\":{},\"stage\":{},\"stages\":{}",
                reason, quality, coverage, result, stage_before, dev.max_stages
            ),
        );
    }
    let up = match xfer(
        dev,
        CMD_ENROLL,
        CMD1_DEFAULT,
        &[1, SENSOR_CONFIG[2], SENSOR_CONFIG[3]],
        ACK_TIMEOUT_MS,
        DATA_TIMEOUT_MS,
    ) {
        Ok(p) => p,
        Err(f) => {
            let _ = shield_best_effort(dev, false);
            dev.enroll = None;
            return err_body(id, &f);
        }
    };
    let eresult = result_of(&up);
    let outcome = match classify_enroll_update(eresult, &up.payload) {
        Ok(o) => o,
        Err(e) => {
            let _ = shield_best_effort(dev, false);
            dev.enroll = None;
            return err_body(id, &Failure::new("protocol", e));
        }
    };
    let overlay = up.payload.get(1).copied().unwrap_or(0);
    let preoverlay = up.payload.get(2).copied().unwrap_or(0);
    log(&format!(
        "enroll stage {}/{}: update result=0x{:02x} overlay={} preoverlay={} -> {:?}",
        stage_before + 1,
        dev.max_stages,
        eresult,
        overlay,
        preoverlay,
        outcome
    ));
    match outcome {
        UpdateOutcome::Overlap => {
            if let Some(e) = dev.enroll.as_mut() {
                e.awaiting_up = true;
            }
            return ok_body(
                id,
                &format!(
                    "\"op\":\"enroll_capture\",\"retry\":true,\"reason\":\"overlap\",\"overlay\":{},\"preoverlay\":{},\"stage\":{},\"stages\":{}",
                    overlay, preoverlay, stage_before, dev.max_stages
                ),
            );
        }
        UpdateOutcome::Rollback => {
            if let Some(e) = dev.enroll.as_mut() {
                e.awaiting_up = true;
            }
            return ok_body(
                id,
                &format!(
                    "\"op\":\"enroll_capture\",\"retry\":true,\"reason\":\"rollback\",\"result\":{},\"stage\":{},\"stages\":{}",
                    eresult, stage_before, dev.max_stages
                ),
            );
        }
        UpdateOutcome::Advance => {}
    }
    let stage = stage_before + 1;
    let complete = stage >= dev.max_stages;
    if let Some(e) = dev.enroll.as_mut() {
        e.stage = stage;
        // libfprint skips WAIT_FINGER_UP once enrollment is complete.
        e.awaiting_up = !complete;
    }
    ok_body(
        id,
        &format!(
            "\"op\":\"enroll_capture\",\"retry\":false,\"complete\":{},\"stage\":{},\"stages\":{},\"quality\":{},\"coverage\":{},\"overlay\":{},\"preoverlay\":{}",
            complete, stage, dev.max_stages, quality, coverage, overlay, preoverlay
        ),
    )
}

fn op_enroll_commit(state: &mut Option<Device>, id: Option<i64>, user_id: &str) -> String {
    let dev = match ensure_device(state) {
        Ok(d) => d,
        Err(f) => return err_body(id, &f),
    };
    let (tid, stage, awaiting_up) = match dev.enroll.as_ref() {
        Some(e) => (e.tid, e.stage, e.awaiting_up),
        None => return err_body(id, &Failure::new("no_enrollment", "call enroll_begin first")),
    };
    if user_id.is_empty() {
        return err_body(id, &Failure::new("invalid", "user_id is required"));
    }
    if stage < dev.max_stages || awaiting_up {
        let _ = shield_best_effort(dev, false);
        dev.enroll = None;
        return err_body(
            id,
            &Failure::new(
                "incomplete",
                format!("enrollment incomplete ({}/{} stages)", stage, dev.max_stages),
            ),
        );
    }
    // libfprint CHECK4DUPLICATE payload is the same 3-byte dummy buffer:
    // [0, config[4], config[5]]. The old [1, config[2], config[3]] made the
    // sensor answer as a duplicate even for a fresh finger.
    let dup = match xfer(
        dev,
        CMD_CHECK_DUPLICATE,
        CMD1_DEFAULT,
        &[0, SENSOR_CONFIG[4], SENSOR_CONFIG[5]],
        ACK_TIMEOUT_MS,
        DATA_TIMEOUT_MS,
    ) {
        Ok(p) => p,
        Err(f) => {
            let _ = shield_best_effort(dev, false);
            dev.enroll = None;
            return err_body(id, &f);
        }
    };
    let dup_result = result_of(&dup);
    if dup_result != RESULT_OK {
        let _ = shield_best_effort(dev, false);
        dev.enroll = None;
        return err_body(
            id,
            &Failure::new(
                "duplicate",
                format!("this finger is already enrolled (check duplicate result 0x{:02x})", dup_result),
            ),
        );
    }
    let payload = build_finger_template(&tid, user_id);
    let committed = match xfer(dev, CMD_COMMIT, CMD1_DEFAULT, &payload, ACK_TIMEOUT_MS, DATA_TIMEOUT_MS) {
        Ok(p) => p,
        Err(f) => {
            let _ = shield_best_effort(dev, false);
            dev.enroll = None;
            return err_body(id, &f);
        }
    };
    if result_of(&committed) >= 0x80 {
        let r = result_of(&committed);
        let _ = shield_best_effort(dev, false);
        dev.enroll = None;
        return err_body(id, &Failure::new("commit", format!("commit failed: 0x{:02x}", r)));
    }
    if let Some(e) = dev.enroll.as_mut() {
        e.user_id = user_id.to_string();
    }
    let _ = shield_best_effort(dev, false);
    dev.enroll = None;
    // COMMIT already succeeded; a post-commit list refresh failure must not
    // turn a stored template into a reported enrollment failure.
    if let Err(f) = refresh_list(dev) {
        log(&format!("enroll commit: post-commit list refresh failed: {}", f.message));
        dev.list_issues = vec![format!("post-commit list refresh failed: {}", f.message)];
        if !dev.templates.iter().any(|t| t.template_id == tid) {
            dev.templates.push(Template {
                finger_index: 1,
                template_id: tid,
                user_id: user_id.to_string(),
            });
        }
    }
    let (name, email) = split_user_id(user_id);
    ok_body(
        id,
        &format!(
            "\"op\":\"enroll_commit\",\"templateId\":\"{}\",\"userId\":\"{}\",\"name\":\"{}\",\"email\":\"{}\",\"templates\":{},\"listIssues\":{}",
            hex(&tid),
            json::escape(user_id),
            json::escape(&name),
            json::escape(&email),
            templates_json(&dev.templates),
            list_issues_json(&dev.list_issues)
        ),
    )
}

fn op_enroll_cancel(state: &mut Option<Device>, id: Option<i64>) -> String {
    let dev = match ensure_device(state) {
        Ok(d) => d,
        Err(f) => return err_body(id, &f),
    };
    let _ = shield_best_effort(dev, false);
    dev.enroll = None;
    ok_body(id, "\"op\":\"enroll_cancel\"")
}

fn op_delete_all(state: &mut Option<Device>, id: Option<i64>) -> String {
    let dev = match ensure_device(state) {
        Ok(d) => d,
        Err(f) => return err_body(id, &f),
    };
    let pkg = match xfer(dev, CMD_DELETE_TEMPLATE, CMD1_DELETE_ALL, &[], ACK_TIMEOUT_MS, DATA_TIMEOUT_MS) {
        Ok(p) => p,
        Err(f) => {
            log(&format!("delete_all: command failed: {}", f.message));
            return err_body(id, &f);
        }
    };
    let r = result_of(&pkg);
    log(&format!("delete_all: result=0x{:02x}", r));
    if r >= 0x80 && r != proto::RESULT_NO_SUCH_ID {
        return err_body(id, &Failure::new("delete", format!("delete failed: 0x{:02x}", r)));
    }
    dev.enroll = None;
    match refresh_list(dev) {
        Ok(()) => {
            if !dev.templates.is_empty() {
                return err_body(
                    id,
                    &Failure::new(
                        "delete",
                        format!(
                            "reader still reports {} template(s) after delete_all",
                            dev.templates.len()
                        ),
                    ),
                );
            }
            ok_body(
                id,
                &format!(
                    "\"op\":\"delete_all\",\"templates\":{},\"listVerified\":true,\"listIssues\":{}",
                    templates_json(&dev.templates),
                    list_issues_json(&dev.list_issues)
                ),
            )
        }
        Err(f) => {
            // The delete command itself succeeded; report that honestly and
            // surface the failed list re-read instead of pretending we know
            // the storage is empty.
            log(&format!("delete_all: post-delete list refresh failed: {}", f.message));
            let issue = format!("post-delete list refresh failed: {}", f.message);
            dev.templates.clear();
            dev.list_issues = vec![issue.clone()];
            ok_body(
                id,
                &format!(
                    "\"op\":\"delete_all\",\"templates\":[],\"listVerified\":false,\"listIssues\":{}",
                    list_issues_json(&dev.list_issues)
                ),
            )
        }
    }
}

fn handle_request(state: &mut Option<Device>, line: &str) -> String {
    let id = json::get_i64(line, "id");
    let op = match json::get_string(line, "op") {
        Some(o) => o,
        None => return err_body(id, &Failure::new("invalid", "missing op")),
    };
    match op.as_str() {
        "ping" => ok_body(id, "\"op\":\"ping\",\"pong\":true"),
        "usb_devices" => {
            let usb = usb_list_json();
            ok_body(id, &format!("\"op\":\"usb_devices\",\"usb\":{}", usb))
        }
        "info" => op_info(state, id),
        "list" => op_list(state, id),
        "identify" => {
            let timeout = json::get_i64(line, "timeout_ms").unwrap_or(12000).max(1000) as u32;
            let expected = json::get_string(line, "user_id");
            op_identify(state, id, timeout, expected.as_deref())
        }
        "enroll_begin" => op_enroll_begin(state, id),
        "enroll_capture" => {
            let timeout = json::get_i64(line, "timeout_ms").unwrap_or(12000).max(1000) as u32;
            op_enroll_capture(state, id, timeout)
        }
        "enroll_commit" => {
            let uid = json::get_string(line, "user_id").unwrap_or_default();
            op_enroll_commit(state, id, &uid)
        }
        "enroll_cancel" => op_enroll_cancel(state, id),
        "delete_all" => op_delete_all(state, id),
        "release" => {
            // Close the reader handle so another tab/device tool can use it.
            drop(state.take());
            ok_body(id, "\"op\":\"release\"")
        }
        other => err_body(id, &Failure::new("unknown_op", format!("unknown op '{}'", other))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn enroll_update_classification_matches_libfprint() {
        // Normal advance (result OK, preoverlay 0x20 <= 0x50).
        let payload = [0x00, 0x30, 0x20];
        assert_eq!(classify_enroll_update(0x00, &payload), Ok(UpdateOutcome::Advance));

        // Overlap is checked before rollback, matching fp_enroll_update_cb.
        let payload = [0x80, 0x30, 0x51];
        assert_eq!(classify_enroll_update(0x80, &payload), Ok(UpdateOutcome::Overlap));

        // result >= 0x80 means rollback.
        let payload = [0x80, 0x30, 0x20];
        assert_eq!(classify_enroll_update(0x80, &payload), Ok(UpdateOutcome::Rollback));

        // Legacy 0x73 code is treated as rollback even though < 0x80.
        let payload = [0x73, 0x30, 0x20];
        assert_eq!(classify_enroll_update(0x73, &payload), Ok(UpdateOutcome::Rollback));

        // Short responses are protocol errors, never silently accepted.
        assert!(classify_enroll_update(0x00, &[0x00, 0x01]).is_err());
    }

    #[test]
    fn enroll_protocol_payloads_match_libfprint() {
        // Capture (enroll): [0, config[4], config[5]].
        assert_eq!(&[0u8, SENSOR_CONFIG[4], SENSOR_CONFIG[5]], &[0, 0x0f, 0x41]);
        // Enroll update: [1, config[2], config[3]].
        assert_eq!(&[1u8, SENSOR_CONFIG[2], SENSOR_CONFIG[3]], &[1, 0x64, 0x50]);
        // Check duplicate: [0, config[4], config[5]] (not config[2]/config[3]).
        assert_eq!(&[0u8, SENSOR_CONFIG[4], SENSOR_CONFIG[5]], &[0, 0x0f, 0x41]);
    }
}


const UI_BODY: &str = r#"{"type":"stack","gap":3,"children":[{"type":"grid","cols":2,"children":[{"type":"panel","label":"Daemon pod","statusDot":{"path":"pod.running"},"value":{"when":{"path":"pod.name"},"then":{"concat":[{"path":"pod.ns"},"/",{"path":"pod.name"}]},"else":"not scheduled"},"detail":{"when":{"path":"pod.name"},"then":{"when":{"path":"pod.running"},"then":"WASI Preview 1 module verified and running","else":{"concat":["pod ",{"path":"pod.status"}]}},"else":"waiting for controller"}},{"type":"panel","label":"Reader","value":{"path":"fingerprint.readerName","default":"No reader connected"},"detail":{"path":"fingerprint.fwVersion","default":"WebUSB · Goodix MOC"}}]},{"type":"callout","tone":"error","text":{"path":"fingerprint.error"},"when":{"path":"fingerprint.error"}},{"type":"callout","tone":"info","text":{"concat":["Enrollment in progress — touch the reader repeatedly (",{"path":"fingerprint.enrollStage"},"/",{"path":"fingerprint.enrollStages","default":12},").",{"when":{"path":"fingerprint.error"},"then":{"concat":[" · ",{"path":"fingerprint.error"}]},"else":""}]},"when":{"path":"fingerprint.enrolling"}},{"type":"row","wrap":true,"children":[{"type":"button","label":"Connect reader","icon":"usb","variant":"outline","action":{"id":"connect-reader","capability":"lens.host.usb-request.v1"}},{"type":"button","label":"Refresh info","icon":"refresh","variant":"outline","action":{"id":"refresh-info","rpc":"info","capability":"lens.host.fingerprint-reader.v1"},"disabled":{"any":[{"path":"fingerprint.busy"},{"not":{"path":"pod.running"}}]},"pending":{"path":"fingerprint.busy","equals":"info"}},{"type":"button","label":{"when":{"path":"fingerprint.busy","equals":"verify"},"then":"Touch reader…","else":"Verify fingerprint"},"icon":"scan","variant":"default","action":{"id":"verify","rpc":"identify","capability":"lens.host.device-identity.v1"},"disabled":{"any":[{"path":"fingerprint.busy"},{"path":"fingerprint.enrolling"}]},"pending":{"path":"fingerprint.busy","equals":"verify"}},{"type":"button","label":{"when":{"path":"fingerprint.enrolling"},"then":"Enrolling…","else":"Enroll finger"},"icon":"fingerprint","variant":"outline","action":{"id":"enroll","capability":"lens.host.device-identity.v1"},"disabled":{"any":[{"path":"fingerprint.busy"},{"path":"fingerprint.enrolling"}]},"pending":{"path":"fingerprint.enrolling"}},{"type":"button","label":"Cancel","variant":"outline","action":{"id":"cancel-enroll"},"when":{"path":"fingerprint.enrolling"}},{"type":"button","label":"Clear templates","icon":"trash","variant":"outline","action":{"id":"delete-all","rpc":"delete_all","capability":"lens.host.fingerprint-reader.v1"},"disabled":{"any":[{"path":"fingerprint.busy"},{"path":"fingerprint.enrolling"}]},"pending":{"path":"fingerprint.busy","equals":"delete"}}]},{"type":"stats","items":[{"label":"Max prints","value":{"path":"fingerprint.maxPrints","default":20},"mono":true},{"label":"Device templates","value":{"count":{"path":"fingerprint.templates"}},"mono":true},{"label":"Last verified","value":{"coalesce":[{"path":"fingerprint.verifiedAt"},{"path":"device.fpVerifiedAt"}]},"format":"timeAgo"}]},{"type":"table","path":"fingerprint.templates","when":{"path":"fingerprint.templates","truthy":true},"columns":["User ID","Template","Bound"],"row":[{"type":"text","text":{"path":"row.userId"},"mono":true,"tone":"strong"},{"type":"text","text":{"path":"row.templateId"},"mono":true,"tone":"muted"},{"type":"badge","label":"this device","icon":"check","tone":"success","when":{"any":[{"path":"row.templateId","equalsPath":"device.fpTemplateId"},{"path":"row.userId","equalsPath":"device.fpUserId"}]},"fallback":{"type":"text","text":"—","tone":"muted"}}]},{"type":"empty","text":"The reader reports no enrolled templates. Enroll a finger to bind it to this device.","when":{"all":[{"not":{"path":"fingerprint.templates","truthy":true}},{"path":"fingerprint.status","equals":"connected"}]}}]}"#;

fn ui_event(revision: u64) -> String {
    let mut line = String::new();
    line.push_str("{\"event\":\"ui\",\"protocol\":\"lenslite-ui/v1\",\"surface\":\"fingerprint.reader\",\"revision\":");
    line.push_str(&revision.to_string());
    line.push_str(",\"title\":\"Fingerprint hardware identity\",\"icon\":\"fingerprint\",\"iconTone\":\"emerald\",\"badge\":{\"label\":\"session verified\",\"icon\":\"shield\",\"tone\":\"success\",\"when\":{\"path\":\"fingerprint.ready\"}},\"help\":{\"title\":\"Goodix reader via WASI daemon\",\"label\":\"How fingerprint identity works\",\"paragraphs\":[\"The signed fingerprint-daemon WASI Preview 1 pod in kube-system owns the Goodix protocol and talks to the USB reader through the page's WebUSB handle. Matching happens on the sensor; the daemon never receives raw fingerprints.\",\"A fresh match unlocks invites and joins for 10 minutes.\"]},\"body\":");
    line.push_str(UI_BODY);
    line.push('}');
    line
}

fn main() {
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    let _ = writeln!(
        out,
        "{{\"event\":\"ready\",\"service\":\"fingerprint-daemon\",\"version\":\"{}\",\"wasi\":\"preview1\"}}",
        VERSION
    );
    let mut revision: u64 = 0;
    let _ = writeln!(out, "{}", ui_event(revision));
    revision += 1;
    let _ = out.flush();

    let stdin = std::io::stdin();
    let mut reader = stdin.lock();
    let mut state: Option<Device> = None;
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line) {
            Ok(0) => break,
            Ok(_) => {
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    continue;
                }
                let resp = handle_request(&mut state, trimmed);
                let _ = writeln!(out, "{}", resp);
                let _ = writeln!(out, "{}", ui_event(revision));
                revision += 1;
                let _ = out.flush();
            }
            Err(e) => {
                let _ = writeln!(out, "{{\"ok\":false,\"code\":\"io\",\"error\":\"stdin: {}\"}}", json::escape(&e.to_string()));
                let _ = writeln!(out, "{}", ui_event(revision));
                let _ = out.flush();
                break;
            }
        }
    }
}
