/* @refresh reload */
import { render } from "solid-js/web";
import "./lib/host-entropy";
import "./app.css";
import { hydrateClusterState } from "./lib/store";
import { ensureCrossOriginIsolation } from "./lib/push";
void ensureCrossOriginIsolation();
const root = document.getElementById("root");
if (!root)
    throw new Error("#root not found");
async function start() {
    try {
        await hydrateClusterState();
    }
    catch {
        /* IndexedDB unavailable: the app starts with fresh state */
    }
    const { App } = await import("./App");
    render(() => <App />, root);
}
void start();
