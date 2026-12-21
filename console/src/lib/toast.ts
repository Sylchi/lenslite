import { createSignal } from "solid-js";

export type ToastKind = "ok" | "err" | "info" | "warn";
export interface ToastItem {
  id: number;
  message: string;
  kind: ToastKind;
}

const [toasts, setToasts] = createSignal<ToastItem[]>([]);
export { toasts };

let seq = 0;

export function dismissToast(id: number) {
  setToasts((list) => list.filter((t) => t.id !== id));
}

export function toast(message: string, kind: ToastKind = "info", ms = 3600) {
  const id = ++seq;
  setToasts((list) => [...list, { id, message, kind }]);
  if (ms > 0) setTimeout(() => dismissToast(id), ms);
  return id;
}

// `copyText` in core.ts dispatches this event instead of importing toast directly.
window.addEventListener("lenslite:toast", (e: any) => {
  const d = e.detail || {};
  if (d.message) toast(String(d.message), d.kind || "ok", d.kind === "err" ? 5500 : 2400);
});
