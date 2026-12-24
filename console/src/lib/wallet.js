/* MESH wallet helpers.
 *
 * Amounts are integer micro-MESH (6 decimals). Arithmetic that decides money
 * (fees, USDC conversion, rent totals) runs through the generated WAT/WASM
 * core so the browser and the gateway agree on rounding. The device identity
 * itself stays in identity.js: the wallet has no separate private key.
 */
import { WALLET_CORE_WASM_B64 } from "./wallet-core.generated";
import { S } from "./store";
export const MESH_DECIMALS = 6;
export const MESH_MICROS = 1_000_000;
export const USDC_DECIMALS = 6;
export const USDC_MICROS = 1_000_000;
let corePromise = null;
function decodeBase64(text) {
    const bin = atob(String(text || ""));
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++)
        out[i] = bin.charCodeAt(i);
    return out;
}
export function walletCore() {
    if (!corePromise) {
        corePromise = WebAssembly.instantiate(decodeBase64(WALLET_CORE_WASM_B64), {}).then(({ instance }) => instance.exports);
    }
    return corePromise;
}
function big(value) {
    return BigInt(Math.trunc(Number(value) || 0));
}
function safeNumber(value, label) {
    const n = typeof value === "bigint" ? Number(value) : Number(value);
    if (!Number.isSafeInteger(n))
        throw new Error((label || "wallet amount") + " is too large");
    return n;
}
export function formatUnits(micros, decimals = MESH_DECIMALS) {
    const n = Math.trunc(Number(micros) || 0);
    const neg = n < 0;
    const abs = Math.abs(n);
    const base = 10 ** decimals;
    const whole = Math.floor(abs / base);
    const frac = String(abs % base).padStart(decimals, "0").replace(/0+$/, "");
    return (neg ? "-" : "") + String(whole) + (frac ? "." + frac : "");
}
export function formatMesh(micros) {
    return formatUnits(micros, MESH_DECIMALS);
}
export function formatUsdc(micros) {
    return formatUnits(micros, USDC_DECIMALS);
}
export function parseUnits(text, decimals = MESH_DECIMALS) {
    const raw = String(text == null ? "" : text).trim();
    if (!/^\d+(?:\.\d+)?$/.test(raw))
        return null;
    const [whole, frac = ""] = raw.split(".");
    if (frac.length > decimals)
        return null;
    const value = BigInt(whole) * 10n ** BigInt(decimals) + BigInt((frac + "0".repeat(decimals)).slice(0, decimals));
    if (value > BigInt(Number.MAX_SAFE_INTEGER))
        return null;
    return Number(value);
}
export function parseMesh(text) {
    return parseUnits(text, MESH_DECIMALS);
}
export function parseUsdc(text) {
    return parseUnits(text, USDC_DECIMALS);
}
export async function previewFee(amountMicros, bps) {
    const core = await walletCore();
    const fee = safeNumber(core.fee_bps(big(amountMicros), Number(bps) || 0), "fee");
    const net = safeNumber(core.net_bps(big(amountMicros), Number(bps) || 0), "net");
    return { feeMicros: fee, netMicros: net };
}
export async function previewUsdcToMesh(usdcMicros, meshPerUsdc) {
    const core = await walletCore();
    return safeNumber(core.usdc_to_mesh(big(usdcMicros), Number(meshPerUsdc) || 0), "MESH conversion");
}
export async function previewRentCost(rentPerDayMicros, days) {
    const core = await walletCore();
    return safeNumber(core.rent_cost(big(rentPerDayMicros), Number(days) || 0), "rent total");
}
export function meshToUsdcMicros(meshMicros, meshPerUsdc) {
    const rate = Number(meshPerUsdc) || 0;
    if (rate <= 0)
        return 0;
    return Math.max(0, Math.floor((Number(meshMicros) || 0) / rate));
}
export function estimateCasFeeMicros(bytes, perMbMicros) {
    const size = Number(bytes) || 0;
    const rate = Number(perMbMicros) || 0;
    if (!size || !rate)
        return 0;
    return Math.max(1, Math.ceil((size * rate) / (1024 * 1024)));
}
export function shortWallet(address, head = 10, tail = 6) {
    const text = String(address || "");
    if (text.length <= head + tail + 1)
        return text;
    return text.slice(0, head) + "…" + text.slice(-tail);
}
export function walletReady() {
    return !!(S.wallet && S.wallet.address);
}
export function walletBalance() {
    return Number(S.wallet?.balanceMicros || 0);
}
export function walletConfig() {
    return S.wallet?.config || null;
}
export function walletDepositEnabled() {
    return !!(S.wallet?.config && S.wallet.config.deposit && S.wallet.config.deposit.enabled);
}
export function walletWithdrawEnabled() {
    return !!(S.wallet?.config && S.wallet.config.withdraw && S.wallet.config.withdraw.enabled);
}
