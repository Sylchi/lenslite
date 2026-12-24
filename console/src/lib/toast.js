import { createSignal } from "solid-js";
const [toasts, setToasts] = createSignal([]);
export { toasts };
let seq = 0;
export function dismissToast(id) {
    setToasts((list) => list.filter((t) => t.id !== id));
}
export function toast(message, kind = "info", ms = 3600) {
    const id = ++seq;
    setToasts((list) => [...list, { id, message, kind }]);
    if (ms > 0)
        setTimeout(() => dismissToast(id), ms);
    return id;
}
// `copyText` in core.ts dispatches this event instead of importing toast directly.
window.addEventListener("lenslite:toast", (e) => {
    const d = e.detail || {};
    if (d.message)
        toast(String(d.message), d.kind || "ok", d.kind === "err" ? 5500 : 2400);
});
