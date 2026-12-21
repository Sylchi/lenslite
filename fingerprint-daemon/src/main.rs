//! LensLite fingerprint daemon (WASI Preview 1).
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
const EP_OUT: u32 = 0x01;
const EP_IN: u32 = 0x03;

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
}

struct Device {
    handle: i32,
    dirty: bool,
    seq: u8,
    max_prints: u8,
    max_stages: u8,
    version: Version,
    templates: Vec<Template>,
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
    let n = unsafe {
        usb_bulk_in(dev.handle, EP_IN, buf.as_mut_ptr(), buf.len() as u32, timeout_ms.max(1))
    };
    if n < 0 {
        dev.dirty = true;
        return Err(Failure::new("usb_error", last_usb_error()));
    }
    if n == 0 {
        return Ok(None);
    }
    let pkg = parse_package(&buf[..n as usize]).map_err(|e| Failure::new("protocol", e))?;
    Ok(Some(pkg))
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
    if sent < 0 {
        dev.dirty = true;
        return Err(Failure::new("usb_error", format!("bulk OUT failed: {}", last_usb_error())));
    }
    let mut acks = 0;
    let mut timeout = ack_timeout_ms;
    loop {
        let pkg = match recv_package(dev, timeout)? {
            Some(p) => p,
            None => {
                if acks == 0 {
                    return Err(Failure::new("timeout", "device did not acknowledge the command"));
                }
                return Err(Failure::new("timeout", "device did not return a response"));
            }
        };
        if pkg.cmd0 == RESPONSE_ACK {
            if pkg.payload.len() < 2 || pkg.payload[1] != cmd0 {
                return Err(Failure::new("protocol", "unexpected ACK command"));
            }
            acks += 1;
            if acks > 4 {
                return Err(Failure::new("protocol", "too many ACK packages"));
            }
            timeout = data_timeout_ms;
            continue;
        }
        if pkg.cmd0 != cmd0 || pkg.cmd1 != cmd1 {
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
    let vp = xfer(dev, CMD_GET_VERSION, CMD1_DEFAULT, &[0], 2000, 2000)?;
    let version = parse_version(&vp.payload).map_err(|e| Failure::new("protocol", e))?;
    if version.fw_type != "APP" {
        return Err(Failure::new(
            "firmware",
            format!("unsupported firmware type '{}' (update with fwupd)", version.fw_type),
        ));
    }
    let cfg = build_sensor_config(dev.max_stages);
    let cp = xfer(dev, CMD_UPDATE_CONFIG, CMD1_CONFIG_FLASH, &cfg, 2000, 2000)?;
    if cp.payload.len() >= 3 && cp.payload[2] > 0 {
        dev.max_prints = cp.payload[2];
    }
    dev.version = version;
    refresh_list(dev)?;
    Ok(())
}

fn refresh_list(dev: &mut Device) -> Result<(), Failure> {
    let lp = xfer(dev, CMD_GET_FINGER_LIST, CMD1_DEFAULT, &[0], 2000, 2000)?;
    let (_, templates) = parse_finger_list(&lp.payload).map_err(|e| Failure::new("protocol", e))?;
    dev.templates = templates;
    Ok(())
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
    if xfer(dev, CMD_PWR_BTN_SHIELD, cmd1, &[], 2000, 2000).is_err() {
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
            let fields = format!(
                "\"op\":\"info\",\"version\":{},\"device\":{{\"maxPrints\":{},\"maxEnrollStages\":{}}},\"templates\":{},\"usb\":{}",
                version_json(&dev.version),
                dev.max_prints,
                dev.max_stages,
                templates_json(&dev.templates),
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
                    "\"op\":\"list\",\"templates\":{},\"maxPrints\":{}",
                    templates_json(&dev.templates),
                    dev.max_prints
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
        2000,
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
    if result != RESULT_OK {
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
    let idp = match xfer(dev, CMD_IDENTIFY, CMD1_DEFAULT, &[0u8; 32], 2000, 5000) {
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
    let pkg = xfer(dev, CMD_PWR_BTN_SHIELD, cmd1, &[], 2000, 2000)?;
    let _ = result_of(&pkg);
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
    if let Err(f) = refresh_list(dev) {
        return err_body(id, &f);
    }
    if dev.templates.len() >= dev.max_prints as usize {
        return err_body(id, &Failure::new("full", "fingerprint storage is full"));
    }
    if let Err(f) = shield_checked(dev, true) {
        return err_body(id, &f);
    }
    let init = match xfer(dev, CMD_ENROLL_INIT, CMD1_DEFAULT, &[0], 2000, 2000) {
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
    dev.enroll = Some(EnrollState { tid, stage: 0, user_id: String::new() });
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
    let cap = match xfer(
        dev,
        CMD_CAPTURE,
        CMD1_DEFAULT,
        &[0, SENSOR_CONFIG[4], SENSOR_CONFIG[5]],
        2000,
        timeout_ms.max(1000),
    ) {
        Ok(p) => p,
        Err(f) => {
            if f.code == "timeout" {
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
        return ok_body(
            id,
            &format!(
                "\"op\":\"enroll_capture\",\"retry\":true,\"reason\":\"{}\",\"quality\":{},\"coverage\":{},\"stage\":{},\"stages\":{}",
                reason, quality, coverage, stage_before, dev.max_stages
            ),
        );
    }
    let up = match xfer(dev, CMD_ENROLL, CMD1_DEFAULT, &[1, SENSOR_CONFIG[2], SENSOR_CONFIG[3]], 2000, 2000) {
        Ok(p) => p,
        Err(f) => {
            let _ = shield_best_effort(dev, false);
            dev.enroll = None;
            return err_body(id, &f);
        }
    };
    let eresult = result_of(&up);
    if eresult >= 0x80 {
        return ok_body(
            id,
            &format!(
                "\"op\":\"enroll_capture\",\"retry\":true,\"reason\":\"rollback\",\"stage\":{},\"stages\":{}",
                stage_before, dev.max_stages
            ),
        );
    }
    let preoverlay = up.payload.get(2).copied().unwrap_or(0);
    if preoverlay > SENSOR_CONFIG[3] {
        return ok_body(
            id,
            &format!(
                "\"op\":\"enroll_capture\",\"retry\":true,\"reason\":\"overlap\",\"stage\":{},\"stages\":{}",
                stage_before, dev.max_stages
            ),
        );
    }
    let stage = stage_before + 1;
    {
        let e = dev.enroll.as_mut().unwrap();
        e.stage = stage;
    }
    let complete = stage >= dev.max_stages;
    if !complete {
        // Wait for the finger to lift before the next sample (bounded).
        let wait_until = Instant::now() + Duration::from_millis(8000);
        loop {
            let remaining = wait_until.saturating_duration_since(Instant::now()).as_millis() as u32;
            if remaining < 100 {
                break;
            }
            match xfer(dev, CMD_FINGER_MODE, CMD1_FINGER_UP, &[0], 2000, remaining.min(10000)) {
                Ok(p) => {
                    let r = result_of(&p);
                    if r == RESULT_OK {
                        break;
                    }
                    if r != proto::RESULT_FINGER_UP_TIMEOUT {
                        break;
                    }
                }
                Err(f) => {
                    if f.code == "timeout" {
                        dev.dirty = true;
                        dev.enroll = None;
                        return err_body(id, &Failure::new("no_finger", "finger did not lift before the timeout"));
                    }
                    break;
                }
            }
        }
    }
    ok_body(
        id,
        &format!(
            "\"op\":\"enroll_capture\",\"retry\":false,\"complete\":{},\"stage\":{},\"stages\":{},\"quality\":{},\"coverage\":{}",
            complete, stage, dev.max_stages, quality, coverage
        ),
    )
}

fn op_enroll_commit(state: &mut Option<Device>, id: Option<i64>, user_id: &str) -> String {
    let dev = match ensure_device(state) {
        Ok(d) => d,
        Err(f) => return err_body(id, &f),
    };
    let (tid, _stage) = match dev.enroll.as_ref() {
        Some(e) => (e.tid, e.stage),
        None => return err_body(id, &Failure::new("no_enrollment", "call enroll_begin first")),
    };
    if user_id.is_empty() {
        return err_body(id, &Failure::new("invalid", "user_id is required"));
    }
    let dup = match xfer(dev, CMD_CHECK_DUPLICATE, CMD1_DEFAULT, &[1, SENSOR_CONFIG[2], SENSOR_CONFIG[3]], 2000, 2000) {
        Ok(p) => p,
        Err(f) => {
            let _ = shield_best_effort(dev, false);
            dev.enroll = None;
            return err_body(id, &f);
        }
    };
    if result_of(&dup) != RESULT_OK {
        let _ = shield_best_effort(dev, false);
        dev.enroll = None;
        return err_body(id, &Failure::new("duplicate", "this finger is already enrolled"));
    }
    let payload = build_finger_template(&tid, user_id);
    let committed = match xfer(dev, CMD_COMMIT, CMD1_DEFAULT, &payload, 2000, 2000) {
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
    if let Err(f) = refresh_list(dev) {
        return err_body(id, &f);
    }
    let (name, email) = split_user_id(user_id);
    ok_body(
        id,
        &format!(
            "\"op\":\"enroll_commit\",\"templateId\":\"{}\",\"userId\":\"{}\",\"name\":\"{}\",\"email\":\"{}\",\"templates\":{}",
            hex(&tid),
            json::escape(user_id),
            json::escape(&name),
            json::escape(&email),
            templates_json(&dev.templates)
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
    let pkg = match xfer(dev, CMD_DELETE_TEMPLATE, CMD1_DELETE_ALL, &[], 2000, 2000) {
        Ok(p) => p,
        Err(f) => return err_body(id, &f),
    };
    let r = result_of(&pkg);
    if r >= 0x80 && r != proto::RESULT_NO_SUCH_ID {
        return err_body(id, &Failure::new("delete", format!("delete failed: 0x{:02x}", r)));
    }
    dev.enroll = None;
    if let Err(f) = refresh_list(dev) {
        return err_body(id, &f);
    }
    ok_body(id, "\"op\":\"delete_all\",\"templates\":[]")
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

fn main() {
    let stdout = std::io::stdout();
    let mut out = stdout.lock();
    let _ = writeln!(
        out,
        "{{\"event\":\"ready\",\"service\":\"fingerprint-daemon\",\"version\":\"{}\",\"wasi\":\"preview1\"}}",
        VERSION
    );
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
                let _ = out.flush();
            }
            Err(e) => {
                let _ = writeln!(out, "{{\"ok\":false,\"code\":\"io\",\"error\":\"stdin: {}\"}}", json::escape(&e.to_string()));
                let _ = out.flush();
                break;
            }
        }
    }
}
