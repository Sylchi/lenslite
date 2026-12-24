/* xterm.js glue for the kube-core cluster shell. */
import { createSignal } from "solid-js";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { WebglAddon } from "@xterm/addon-webgl";
import "./kube-core.js";
import { copyText } from "./core";
import { stateSnapshot, makeKubeHost } from "./mutations";
import { S, save } from "./store";
const kube = () => globalThis.LensKube;
export const TERM = {
    host: null, term: null, fit: null, ro: null, shell: null, proc: null, writer: null,
    starting: false, started: false, frameBuf: "", pending: [], prompt: null, busy: null,
    lineMode: false, buf: "", cursor: 0, histIdx: -1, draft: "", history: [],
    curRow: 0, curCol: 0, atLineStart: true, lastCols: 0, lastRows: 0, promptAt: 0,
    webgl: null, dead: null, fontSize: 13, onChrome: undefined,
};
/* ---------- terminal font size (resizable text, persisted in cluster state) ---------- */
const FONT_MIN = 9, FONT_MAX = 28;
const initialFont = Math.max(FONT_MIN, Math.min(FONT_MAX, Math.round(Number(S.ui.terminal.fontSize) || 13)));
TERM.fontSize = initialFont;
export const [termFontSize, setTermFontSizeSignal] = createSignal(initialFont);
export const [termReady, setTermReady] = createSignal(false);
export function setTermFontSize(px) {
    const size = Math.max(FONT_MIN, Math.min(FONT_MAX, Math.round(px)));
    TERM.fontSize = size;
    setTermFontSizeSignal(size);
    if (S.ui && S.ui.terminal)
        S.ui.terminal.fontSize = size;
    save();
    if (TERM.term) {
        TERM.term.options.fontSize = size;
        requestAnimationFrame(() => fitTerm());
    }
}
export function adjustTermFontSize(delta) {
    setTermFontSize(TERM.fontSize + delta);
}
const stripAnsi = (s) => String(s).replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
function termEscapeSeq(data, i) {
    const rest = data.slice(i);
    const m = /^\x1b(?:\[|O)([0-9;]*)([A-Za-z~])/.exec(rest);
    if (!m)
        return null;
    const params = m[1] || "", final = m[2];
    let key = null;
    if (final === "A")
        key = "up";
    else if (final === "B")
        key = "down";
    else if (final === "C")
        key = params.indexOf(";5") >= 0 ? "wordRight" : "right";
    else if (final === "D")
        key = params.indexOf(";5") >= 0 ? "wordLeft" : "left";
    else if (final === "H")
        key = "home";
    else if (final === "F")
        key = "end";
    else if (final === "~") {
        const p = params.split(";")[0];
        if (p === "1" || p === "7")
            key = "home";
        else if (p === "4" || p === "8")
            key = "end";
        else if (p === "3")
            key = "delete";
    }
    return { key, len: m[0].length };
}
function termWriteRaw(text) {
    if (!TERM.term || !text)
        return;
    TERM.term.write(text);
    if (/\n$/.test(text))
        TERM.atLineStart = true;
    else if (text.length)
        TERM.atLineStart = false;
}
function termRawOut(text) {
    if (!text)
        return;
    termWriteRaw(String(text).replace(/\r\n/g, "\n").replace(/\n/g, "\r\n"));
}
function redrawInput() {
    const t = TERM.term;
    if (!t || !TERM.lineMode || !TERM.prompt)
        return;
    const cols = Math.max(20, t.cols || 80);
    const promptText = TERM.prompt.text || "";
    const plain = stripAnsi(promptText);
    const buf = TERM.buf;
    const L = plain.length + buf.length;
    const pos = plain.length + TERM.cursor;
    const endRow = L > 0 ? Math.floor((L - 1) / cols) : 0;
    let s = "";
    if (TERM.curRow > 0)
        s += "\x1b[" + TERM.curRow + "A";
    s += "\r\x1b[J" + promptText + buf;
    if (pos === L && L > 0) {
        TERM.curRow = endRow;
        TERM.curCol = ((L - 1) % cols) + 1;
    }
    else {
        const row = Math.floor(pos / cols), col = pos % cols;
        const up = endRow - row;
        if (up > 0)
            s += "\x1b[" + up + "A";
        s += "\r";
        if (col > 0)
            s += "\x1b[" + col + "C";
        TERM.curRow = row;
        TERM.curCol = col;
    }
    t.write(s);
    TERM.atLineStart = false;
}
export function clearTerminalScreen() {
    if (!TERM.term)
        return;
    TERM.term.write("\x1b[2J\x1b[3J\x1b[H");
    TERM.atLineStart = true;
    TERM.curRow = 0;
    TERM.curCol = 0;
    if (TERM.lineMode)
        redrawInput();
}
function termReset() {
    TERM.frameBuf = "";
    TERM.prompt = null;
    TERM.busy = null;
    TERM.buf = "";
    TERM.cursor = 0;
    TERM.lineMode = false;
    TERM.histIdx = -1;
    TERM.draft = "";
    TERM.curRow = 0;
    TERM.curCol = 0;
    TERM.atLineStart = true;
}
function termDeadNotice() {
    if (!TERM.term)
        return;
    if (!TERM.atLineStart)
        termWriteRaw("\r\n");
    termWriteRaw("\x1b[31m" + (TERM.dead || "the shell is not running") + "\x1b[0m\r\n");
    termWriteRaw("\x1b[2mPress Enter or click \"Restart shell\" to start a fresh one.\x1b[0m\r\n");
    TERM.curRow = 0;
    TERM.curCol = 0;
    TERM.lineMode = false;
}
function termSendLine(line) {
    const shell = TERM.shell;
    if (!shell)
        return;
    try {
        Promise.resolve(shell.runLine(String(line))).catch((e) => {
            if (TERM.shell !== shell || !TERM.term)
                return;
            termRawOut("\x1b[31m" + (e && e.message ? e.message : String(e)) + "\x1b[0m\n");
            try {
                shell.showPrompt();
            }
            catch { /* ignore */ }
        });
    }
    catch (e) {
        termRawOut("\x1b[31m" + (e && e.message ? e.message : String(e)) + "\x1b[0m\n");
    }
}
function faceB_handlePrompt(f) {
    if (!TERM.term)
        return;
    TERM.prompt = f;
    if (TERM.shell)
        TERM.shell.heredoc = !!f.cont;
    TERM.promptAt = Date.now();
    TERM.busy = null;
    TERM.dead = null;
    TERM.curRow = 0;
    TERM.curCol = 0;
    TERM.buf = "";
    TERM.cursor = 0;
    TERM.histIdx = -1;
    TERM.draft = "";
    TERM.lineMode = true;
    if (!TERM.atLineStart) {
        TERM.term.write("\r\n");
        TERM.atLineStart = true;
    }
    redrawInput();
    if (TERM.pending.length) {
        const cmd = TERM.pending.shift();
        setTimeout(() => { if (TERM.lineMode && TERM.prompt && TERM.shell)
            termInject(cmd); }, 0);
    }
}
function faceB_handleFrame(f) {
    if (f.t === "prompt")
        faceB_handlePrompt(f);
    else if (f.t === "busy") {
        TERM.busy = f.cmd || "";
        if (TERM.lineMode)
            TERM.lineMode = false;
    }
    else if (f.t === "clear")
        clearTerminalScreen();
}
function feedTerm(chunk) {
    if (!chunk || !TERM.term)
        return;
    TERM.frameBuf += String(chunk);
    for (;;) {
        const buf = TERM.frameBuf;
        if (!buf)
            return;
        const rs = buf.indexOf("\x1e");
        if (rs < 0) {
            termRawOut(buf);
            TERM.frameBuf = "";
            return;
        }
        if (rs > 0) {
            termRawOut(buf.slice(0, rs));
            TERM.frameBuf = buf.slice(rs);
            continue;
        }
        const us = buf.indexOf("\x1f", 1);
        if (us < 0)
            return;
        const body = buf.slice(1, us);
        TERM.frameBuf = buf.slice(us + 1);
        let f = null;
        try {
            f = JSON.parse(body);
        }
        catch {
            f = null;
        }
        if (f)
            faceB_handleFrame(f);
    }
}
function submitLine() {
    if (!TERM.lineMode || !TERM.shell)
        return;
    const line = TERM.buf;
    termWriteRaw("\r\n");
    TERM.lineMode = false;
    TERM.curRow = 0;
    TERM.curCol = 0;
    if (line.trim()) {
        if (TERM.history[TERM.history.length - 1] !== line)
            TERM.history.push(line);
    }
    TERM.histIdx = -1;
    TERM.draft = "";
    TERM.buf = "";
    TERM.cursor = 0;
    termSendLine(line);
}
function termInject(cmd) {
    if (!TERM.lineMode || !TERM.shell) {
        if (!TERM.pending.includes(cmd))
            TERM.pending.push(cmd);
        return;
    }
    TERM.buf = String(cmd);
    TERM.cursor = TERM.buf.length;
    TERM.histIdx = -1;
    redrawInput();
    submitLine();
}
export function terminalRun(cmd) {
    if (!cmd)
        return;
    focusTerm();
    if (TERM.lineMode && TERM.shell)
        termInject(cmd);
    else
        TERM.pending.push(cmd);
}
function cancelShell(_idle) {
    const sh = TERM.shell;
    if (!sh)
        return;
    sh.cancel();
}
function termCtrlC() {
    if (!TERM.shell) {
        if (TERM.dead)
            void restartShell();
        return;
    }
    if (TERM.lineMode) {
        if (!TERM.atLineStart)
            termWriteRaw("^C\r\n");
        TERM.lineMode = false;
        TERM.buf = "";
        TERM.cursor = 0;
        TERM.histIdx = -1;
        TERM.curRow = 0;
        TERM.curCol = 0;
        cancelShell(true);
    }
    else {
        if (TERM.atLineStart)
            termWriteRaw("^C\r\n");
        cancelShell(false);
    }
}
function termShowList(cands) {
    const t = TERM.term;
    if (!t)
        return;
    const cols = Math.max(20, t.cols || 80);
    const w = Math.min(cols, Math.max(...cands.map((c) => c.length)) + 2);
    const perRow = Math.max(1, Math.floor(cols / w));
    let out = "\r\n";
    for (let i = 0; i < cands.length; i += perRow) {
        let line = "";
        cands.slice(i, i + perRow).forEach((c) => { line += c + " ".repeat(Math.max(1, w - c.length)); });
        out += line.replace(/\s+$/, "") + "\r\n";
    }
    t.write(out);
    TERM.atLineStart = true;
    TERM.curRow = 0;
    TERM.curCol = 0;
    redrawInput();
}
async function termComplete() {
    if (!TERM.lineMode || (TERM.prompt && TERM.prompt.cont))
        return;
    const K = kube();
    if (!K || !TERM.lineMode)
        return;
    let res = null;
    try {
        res = K.complete(TERM.buf, TERM.cursor, stateSnapshot());
    }
    catch {
        res = null;
    }
    if (!res || !res.candidates || !res.candidates.length)
        return;
    const cands = res.candidates;
    const before = TERM.buf.slice(0, res.from), after = TERM.buf.slice(res.to);
    if (cands.length === 1) {
        const c = cands[0];
        const suffix = /[=/]$/.test(c) ? "" : " ";
        TERM.buf = before + c + suffix + after;
        TERM.cursor = before.length + c.length + suffix.length;
        redrawInput();
        return;
    }
    let cp = cands[0];
    for (const c of cands) {
        let i = 0;
        while (i < cp.length && i < c.length && cp[i] === c[i])
            i++;
        cp = cp.slice(0, i);
    }
    if (cp.length > res.to - res.from) {
        TERM.buf = before + cp + after;
        TERM.cursor = before.length + cp.length;
    }
    termShowList(cands);
}
function termApplyEdit(key) {
    if (!TERM.lineMode)
        return;
    const len = TERM.buf.length;
    if (key === "left") {
        if (TERM.cursor > 0) {
            TERM.cursor--;
            redrawInput();
        }
    }
    else if (key === "right") {
        if (TERM.cursor < len) {
            TERM.cursor++;
            redrawInput();
        }
    }
    else if (key === "home") {
        if (TERM.cursor !== 0) {
            TERM.cursor = 0;
            redrawInput();
        }
    }
    else if (key === "end") {
        if (TERM.cursor !== len) {
            TERM.cursor = len;
            redrawInput();
        }
    }
    else if (key === "wordLeft") {
        let j = TERM.cursor;
        while (j > 0 && /\s/.test(TERM.buf[j - 1]))
            j--;
        while (j > 0 && !/\s/.test(TERM.buf[j - 1]))
            j--;
        if (j !== TERM.cursor) {
            TERM.cursor = j;
            redrawInput();
        }
    }
    else if (key === "wordRight") {
        let j = TERM.cursor;
        while (j < len && !/\s/.test(TERM.buf[j]))
            j++;
        while (j < len && /\s/.test(TERM.buf[j]))
            j++;
        if (j !== TERM.cursor) {
            TERM.cursor = j;
            redrawInput();
        }
    }
    else if (key === "delete") {
        if (TERM.cursor < len) {
            TERM.buf = TERM.buf.slice(0, TERM.cursor) + TERM.buf.slice(TERM.cursor + 1);
            redrawInput();
        }
    }
    else if (key === "up" || key === "down") {
        if (TERM.prompt && TERM.prompt.cont)
            return;
        const H = TERM.history;
        if (key === "up") {
            if (!H.length)
                return;
            if (TERM.histIdx === -1) {
                TERM.draft = TERM.buf;
                TERM.histIdx = H.length;
            }
            if (TERM.histIdx > 0) {
                TERM.histIdx--;
                TERM.buf = H[TERM.histIdx];
                TERM.cursor = TERM.buf.length;
                redrawInput();
            }
        }
        else {
            if (TERM.histIdx === -1)
                return;
            TERM.histIdx++;
            if (TERM.histIdx >= H.length) {
                TERM.histIdx = -1;
                TERM.buf = TERM.draft || "";
            }
            else
                TERM.buf = H[TERM.histIdx];
            TERM.cursor = TERM.buf.length;
            redrawInput();
        }
    }
}
function termOnData(data) {
    if (!TERM.term || !data)
        return;
    if (data === "\x03") {
        termCtrlC();
        return;
    }
    if (!TERM.shell) {
        if (TERM.dead && (data === "\r" || data === "\n"))
            void restartShell();
        return;
    }
    if (!TERM.lineMode)
        return;
    let i = 0;
    while (i < data.length) {
        const ch = data[i];
        if (ch === "\x1b") {
            const seq = termEscapeSeq(data, i);
            if (seq) {
                if (seq.key)
                    termApplyEdit(seq.key);
                i += seq.len;
                continue;
            }
            if (data[i + 1] === "[" || data[i + 1] === "O") {
                i += 2;
                continue;
            }
            i++;
            continue;
        }
        if (ch === "\r" || ch === "\n") {
            if (ch === "\n" && i > 0 && data[i - 1] === "\r") {
                i++;
                continue;
            }
            submitLine();
            i++;
            if (!TERM.lineMode)
                break;
            continue;
        }
        if (ch === "\x7f" || ch === "\b") {
            if (TERM.cursor > 0) {
                TERM.buf = TERM.buf.slice(0, TERM.cursor - 1) + TERM.buf.slice(TERM.cursor);
                TERM.cursor--;
                redrawInput();
            }
            i++;
            continue;
        }
        if (ch === "\t") {
            void termComplete();
            i++;
            continue;
        }
        if (ch === "\x01") {
            if (TERM.cursor !== 0) {
                TERM.cursor = 0;
                redrawInput();
            }
            i++;
            continue;
        }
        if (ch === "\x05") {
            if (TERM.cursor !== TERM.buf.length) {
                TERM.cursor = TERM.buf.length;
                redrawInput();
            }
            i++;
            continue;
        }
        if (ch === "\x0b") {
            if (TERM.cursor < TERM.buf.length) {
                TERM.buf = TERM.buf.slice(0, TERM.cursor);
                redrawInput();
            }
            i++;
            continue;
        }
        if (ch === "\x15") {
            if (TERM.cursor > 0) {
                TERM.buf = TERM.buf.slice(TERM.cursor);
                TERM.cursor = 0;
                redrawInput();
            }
            i++;
            continue;
        }
        if (ch === "\x17") {
            if (TERM.cursor > 0) {
                let j = TERM.cursor;
                while (j > 0 && /\s/.test(TERM.buf[j - 1]))
                    j--;
                while (j > 0 && !/\s/.test(TERM.buf[j - 1]))
                    j--;
                TERM.buf = TERM.buf.slice(0, j) + TERM.buf.slice(TERM.cursor);
                TERM.cursor = j;
                redrawInput();
            }
            i++;
            continue;
        }
        if (ch === "\x0c") {
            clearTerminalScreen();
            i++;
            continue;
        }
        if (ch < " " || ch === "\x7f") {
            i++;
            continue;
        }
        let j = i + 1;
        while (j < data.length) {
            const c = data[j];
            if (c < " " || c === "\x7f" || c === "\x1b")
                break;
            j++;
        }
        const run = data.slice(i, j);
        TERM.buf = TERM.buf.slice(0, TERM.cursor) + run + TERM.buf.slice(TERM.cursor);
        TERM.cursor += run.length;
        redrawInput();
        i = j;
    }
}
export function focusTerm() {
    if (TERM.term) {
        try {
            TERM.term.focus();
        }
        catch { /* noop */ }
    }
}
export function fitTerm() {
    if (!TERM.term || !TERM.host || !TERM.host.isConnected)
        return;
    const slot = TERM.host.parentElement;
    if (!slot || slot.clientWidth < 30 || slot.clientHeight < 30)
        return;
    try {
        TERM.fit?.fit();
    }
    catch { /* hidden */ }
}
function startShell() {
    if (TERM.starting || TERM.shell)
        return;
    const K = kube();
    if (!K || typeof K.Shell !== "function") {
        TERM.dead = "the cluster shell engine is not ready yet — wait for the console to finish loading";
        termDeadNotice();
        return;
    }
    TERM.starting = true;
    TERM.dead = null;
    try {
        termReset();
        let shell = null;
        const host = makeKubeHost();
        const io = {
            write(chunk) {
                if (shell && TERM.shell === shell)
                    feedTerm(String(chunk));
            },
        };
        shell = new K.Shell(host, io, { cwd: "/work", mode: "live" });
        TERM.shell = shell;
        TERM.proc = null;
        TERM.writer = null;
        TERM.started = true;
        shell.start();
        TERM.starting = false;
    }
    catch (e) {
        TERM.shell = null;
        TERM.proc = null;
        TERM.writer = null;
        TERM.started = false;
        TERM.starting = false;
        TERM.dead = "could not start the shell: " + (e && e.message ? e.message : String(e));
        termDeadNotice();
    }
}
export async function restartShell() {
    TERM.pending = [];
    const old = TERM.shell;
    TERM.shell = null;
    TERM.proc = null;
    TERM.writer = null;
    TERM.started = false;
    if (old) {
        try {
            old.cancel();
        }
        catch { /* ignore */ }
    }
    termReset();
    if (TERM.term) {
        TERM.term.write("\x1b[2J\x1b[3J\x1b[H");
        TERM.atLineStart = true;
        TERM.curRow = 0;
        TERM.curCol = 0;
    }
    startShell();
    focusTerm();
}
/* Create the xterm instance once and mount it into `host`. WebGL renderer only. */
export function initTerminal(host) {
    if (TERM.term)
        return;
    TERM.host = host;
    const persistedFont = Math.max(FONT_MIN, Math.min(FONT_MAX, Math.round(Number(S.ui.terminal.fontSize) || TERM.fontSize || 13)));
    TERM.fontSize = persistedFont;
    setTermFontSizeSignal(persistedFont);
    const term = new Terminal({
        cursorBlink: true,
        cursorStyle: "bar",
        fontFamily: '"JetBrains Mono", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
        fontSize: TERM.fontSize,
        fontWeight: "400",
        fontWeightBold: "600",
        lineHeight: 1.25,
        letterSpacing: 0,
        scrollback: 1_000_000,
        allowProposedApi: true,
        macOptionIsMeta: true,
        convertEol: false,
        theme: {
            background: "#0b0e13", foreground: "#d4d4d8", cursor: "#60a5fa", cursorAccent: "#0b0e13",
            selectionBackground: "rgba(59,130,246,0.35)",
            black: "#18181b", red: "#f87171", green: "#4ade80", yellow: "#fbbf24", blue: "#60a5fa",
            magenta: "#c084fc", cyan: "#22d3ee", white: "#e4e4e7",
            brightBlack: "#52525b", brightRed: "#fca5a5", brightGreen: "#86efac", brightYellow: "#fde68a",
            brightBlue: "#93c5fd", brightMagenta: "#d8b4fe", brightCyan: "#67e8f9", brightWhite: "#fafafa",
        },
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    term.loadAddon(new WebLinksAddon());
    term.open(host);
    // Prefer WebGL, but fall back to xterm's built-in renderer when WebGL2 is
    // unavailable (headless browsers, remote desktops, blocked GPU contexts).
    TERM.term = term;
    try {
        const webgl = new WebglAddon();
        term.loadAddon(webgl);
        TERM.webgl = webgl;
    }
    catch (e) {
        TERM.webgl = null;
        console.warn("WebGL terminal renderer unavailable; using default renderer", e);
    }
    TERM.fit = fit;
    setTermReady(true);
    term.write('\x1b[2mVision terminal — kubectl + a Node.js shell. Type "help" or "kubectl --help"; Tab completes.\x1b[0m\r\n\r\n');
    TERM.atLineStart = true;
    term.onData((d) => termOnData(d));
    term.onResize(() => {
        const cols = term.cols, rows = term.rows;
        if (cols === TERM.lastCols && rows === TERM.lastRows)
            return;
        TERM.lastCols = cols;
        TERM.lastRows = rows;
        if (TERM.lineMode && TERM.prompt) {
            /* Reflow the active prompt in place instead of appending a fresh prompt
               line on every resize tick (dragging the panel fires many of these). */
            let up = TERM.curRow;
            if (up > 0)
                term.write("\x1b[" + up + "A");
            term.write("\r\x1b[J");
            TERM.curRow = 0;
            TERM.curCol = 0;
            TERM.atLineStart = true;
            redrawInput();
        }
    });
    term.attachCustomKeyEventHandler((ev) => {
        if (ev.type !== "keydown")
            return true;
        const k = ev.key || "";
        if (ev.ctrlKey && !ev.altKey && !ev.metaKey) {
            if (k === "+" || k === "=") {
                ev.preventDefault();
                adjustTermFontSize(1);
                return false;
            }
            if (k === "-" || k === "_") {
                ev.preventDefault();
                adjustTermFontSize(-1);
                return false;
            }
            if (k === "0") {
                ev.preventDefault();
                setTermFontSize(13);
                return false;
            }
        }
        if (ev.ctrlKey && ev.shiftKey && (k === "C" || k === "c")) {
            const sel = term.getSelection();
            if (sel)
                void copyText(sel, "Copied");
            return false;
        }
        if ((ev.ctrlKey && ev.shiftKey && (k === "V" || k === "v")) || (ev.ctrlKey && k === "Insert")) {
            if (navigator.clipboard && navigator.clipboard.readText) {
                navigator.clipboard.readText().then((t) => { if (t)
                    term.paste(t); }).catch(() => { });
            }
            return false;
        }
        return true;
    });
    host.addEventListener("mousedown", (ev) => { if (ev.target === host) {
        ev.preventDefault();
        focusTerm();
    } });
    const slot = host.parentElement;
    if (slot) {
        // Ctrl + mouse wheel zooms the terminal text.
        slot.addEventListener("wheel", (ev) => {
            if (!ev.ctrlKey)
                return;
            ev.preventDefault();
            adjustTermFontSize(ev.deltaY < 0 ? 1 : -1);
        }, { passive: false });
    }
    if (slot && typeof ResizeObserver !== "undefined") {
        TERM.ro = new ResizeObserver(() => fitTerm());
        TERM.ro.observe(slot);
    }
    fitTerm();
    startShell();
}
/* Plain-text dump of the xterm scrollback, for the "Copy output" action. */
export function terminalTranscript() {
    const t = TERM.term;
    if (!t)
        return "";
    const buf = t.buffer.active;
    const lines = [];
    for (let i = 0; i < buf.length; i++) {
        const line = buf.getLine(i);
        lines.push(line ? line.translateToString(true) : "");
    }
    while (lines.length && !lines[lines.length - 1].trim())
        lines.pop();
    return lines.join("\n");
}
export function fitAndFocusTerm() {
    requestAnimationFrame(() => {
        fitTerm();
        setTimeout(() => { fitTerm(); focusTerm(); }, 60);
    });
}
