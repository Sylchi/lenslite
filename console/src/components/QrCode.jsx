import { For, Show, createMemo } from "solid-js";
import { makeQr } from "@/lib/qr";

/** Dependency-free QR renderer. Renders crisp SVG modules with a quiet zone. */
export function QrCode(props) {
    const matrix = createMemo(() => {
        try {
            return makeQr(String(props.value || " "));
        }
        catch {
            return null;
        }
    });
    const modules = () => {
        const m = matrix();
        if (!m)
            return [];
        const out = [];
        const margin = 4;
        const size = m.size + margin * 2;
        let dark = "";
        for (let y = 0; y < m.size; y++) {
            for (let x = 0; x < m.size; x++) {
                if (m.modules[y][x])
                    dark += `M${x + margin} ${y + margin}h1v1h-1z`;
            }
        }
        return { size, dark };
    };
    return (
        <Show
            when={matrix()}
            fallback={
                <div class="grid size-48 place-items-center rounded-lg border border-border bg-background/60 text-[11px] text-muted-foreground">
                    Payload is too large for a QR code
                </div>
            }
        >
            <div class={"inline-flex rounded-lg bg-white p-1 ring-1 ring-border " + (props.class || "")}>
                <svg
                    width={props.size || 208}
                    height={props.size || 208}
                    viewBox={`0 0 ${modules().size} ${modules().size}`}
                    role="img"
                    aria-label={props.label || "QR code"}
                    shape-rendering="crispEdges"
                >
                    <rect width={modules().size} height={modules().size} fill="#ffffff" />
                    <path d={modules().dark} fill="#111827" />
                </svg>
            </div>
        </Show>
    );
}
