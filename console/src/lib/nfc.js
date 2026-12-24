/* Optional Web NFC helpers for invite links and contact cards.
 *
 * Web NFC is available on some Android browsers over HTTPS. When it is missing
 * the UI hides or disables NFC actions and keeps QR, copy/paste and Web Share
 * paths available. No data is stored by the helper.
 */
export function nfcSupported() {
    return typeof window !== "undefined" && "NDEFReader" in window;
}
export async function nfcWrite({ url = "", text = "", title = "Vision" }, opts = {}) {
    if (!nfcSupported())
        return { ok: false, error: "Web NFC is not available in this browser" };
    try {
        const writer = new window.NDEFReader();
        if (typeof writer.write !== "function")
            return { ok: false, error: "This browser cannot write NFC tags" };
        if (opts.signal)
            await writer.write(buildRecords({ url, text, title }), { signal: opts.signal });
        else
            await writer.write(buildRecords({ url, text, title }));
        return { ok: true };
    }
    catch (e) {
        const msg = e && e.message ? e.message : String(e);
        return { ok: false, error: /not supported|not implemented/i.test(msg) ? "NFC writing is not supported on this device" : msg };
    }
}
function buildRecords({ url, text, title }) {
    const records = [];
    if (url) {
        try {
            const absolute = new URL(url, location.href).href;
            records.push({ recordType: "url", data: absolute });
        }
        catch {
            /* fall back to text */
        }
    }
    if (!records.length && text) {
        records.push({ recordType: "text", data: text, lang: "en" });
    }
    else if (text && url) {
        const prefix = title ? title + "\n" : "";
        records.push({ recordType: "text", data: prefix + text, lang: "en" });
    }
    return records;
}
export async function nfcScan(onValue, opts = {}) {
    if (!nfcSupported())
        return { ok: false, error: "Web NFC is not available in this browser", stop: () => { } };
    try {
        const reader = new window.NDEFReader();
        const controller = new AbortController();
        const stop = () => {
            try {
                controller.abort();
            }
            catch { /* ignore */ }
            opts.onStop?.();
        };
        if (opts.signal) {
            if (opts.signal.aborted)
                controller.abort();
            else
                opts.signal.addEventListener("abort", stop, { once: true });
        }
        reader.onreadingerror = () => {
            opts.onError?.("Could not read this NFC tag");
        };
        reader.onreading = (event) => {
            const message = event.message;
            const values = [];
            for (const record of message.records || []) {
                try {
                    if (record.recordType === "url" && record.data) {
                        const decoder = new TextDecoder(record.encoding || "utf-8");
                        const raw = decoder.decode(record.data);
                        // URL records may be empty and carry the URL in `toRecords()`; prefer standard decode.
                        values.push(raw || "");
                    }
                    else if (record.recordType === "text" && record.data) {
                        values.push(new TextDecoder(record.encoding || "utf-8").decode(record.data));
                    }
                    else if (record.data) {
                        values.push(new TextDecoder().decode(record.data));
                    }
                }
                catch { /* skip malformed record */ }
            }
            if (typeof message.toRecords === "function") {
                try {
                    const decoded = message.toRecords().map((r) => r.data || r.recordType === "url" && r.data ? String(r.data) : "").filter(Boolean);
                    if (decoded.length)
                        values.splice(0, values.length, ...decoded);
                }
                catch { /* ignore */ }
            }
            const cleaned = values.map((v) => String(v || "").trim()).filter(Boolean);
            if (cleaned.length)
                onValue(cleaned.find((v) => /^https?:\/\//i.test(v)) || cleaned[0], cleaned);
            stop();
        };
        await reader.scan({ signal: controller.signal });
        return { ok: true, stop };
    }
    catch (e) {
        const msg = e && e.message ? e.message : String(e);
        return { ok: false, error: /not supported|not implemented/i.test(msg) ? "NFC scanning is not supported on this device" : msg, stop: () => { } };
    }
}
