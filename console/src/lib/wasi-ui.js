/* Host side of the declarative WASI UI protocol (`lenslite-ui/v1`).
 *
 * A WASI module emits a surface descriptor on stdout as a JSON event line:
 *   {"event":"ui","protocol":"lenslite-ui/v1","surface":"...","body":{...}}
 * UI nodes name their actions and may bind live values from the host context.
 * The generic renderer component resolves those bindings and dispatches the
 * declared actions back to the host capability layer. */
import { WASI_UI_PROTOCOL } from "./wasi-manifest";
export const WASI_UI_EVENT = "ui";
const NODE_TYPES = new Set([
    "stack",
    "row",
    "grid",
    "panel",
    "callout",
    "button",
    "stats",
    "table",
    "text",
    "badge",
    "empty",
]);
function isRecord(value) {
    return !!value && typeof value === "object" && !Array.isArray(value);
}
function validateNode(node, path, depth, counter, errors) {
    if (depth > 24) {
        errors.push(path + " exceeds maximum UI nesting depth");
        return;
    }
    if (++counter.count > 400) {
        errors.push("UI tree exceeds maximum node count");
        return;
    }
    if (!isRecord(node)) {
        errors.push(path + " must be an object");
        return;
    }
    if (typeof node.type !== "string" || !NODE_TYPES.has(node.type)) {
        errors.push(path + " has unsupported node type '" + String(node.type) + "'");
        return;
    }
    if (node.type === "stack" || node.type === "row" || node.type === "grid") {
        if (!Array.isArray(node.children)) {
            errors.push(path + ".children must be an array");
            return;
        }
        node.children.forEach((child, i) => validateNode(child, path + ".children[" + i + "]", depth + 1, counter, errors));
    }
    if (node.type === "table") {
        if (!Array.isArray(node.columns) || !node.columns.length)
            errors.push(path + ".columns must be a non-empty array");
        if (!Array.isArray(node.row)) {
            errors.push(path + ".row must be an array of cell nodes");
        }
        else {
            node.row.forEach((cell, i) => validateNode(cell, path + ".row[" + i + "]", depth + 1, counter, errors));
        }
    }
}
export function parseWasiUi(raw) {
    if (!isRecord(raw))
        return { ok: false, error: "UI event must be an object" };
    if (raw.protocol !== WASI_UI_PROTOCOL)
        return { ok: false, error: "unsupported UI protocol '" + String(raw.protocol || "") + "'" };
    if (typeof raw.surface !== "string" || !/^[a-z0-9][a-z0-9._-]{0,63}$/.test(raw.surface)) {
        return { ok: false, error: "UI surface identifier is invalid" };
    }
    if (!isRecord(raw.body))
        return { ok: false, error: "UI event has no body node" };
    const errors = [];
    validateNode(raw.body, "body", 0, { count: 0 }, errors);
    if (errors.length)
        return { ok: false, error: errors.join("; ") };
    const ui = {
        protocol: WASI_UI_PROTOCOL,
        surface: raw.surface,
        body: raw.body,
    };
    if (typeof raw.revision === "number" && Number.isFinite(raw.revision))
        ui.revision = raw.revision;
    if (raw.title !== undefined)
        ui.title = raw.title;
    if (typeof raw.icon === "string")
        ui.icon = raw.icon;
    if (typeof raw.iconTone === "string")
        ui.iconTone = raw.iconTone;
    if (isRecord(raw.badge)) {
        if (typeof raw.badge.label !== "string")
            return { ok: false, error: "UI badge needs a label" };
        ui.badge = {
            label: raw.badge.label,
            tone: typeof raw.badge.tone === "string" ? raw.badge.tone : undefined,
            icon: typeof raw.badge.icon === "string" ? raw.badge.icon : undefined,
            when: raw.badge.when,
        };
    }
    if (raw.help !== undefined) {
        if (!isRecord(raw.help) || !Array.isArray(raw.help.paragraphs) || raw.help.paragraphs.some((p) => typeof p !== "string")) {
            return { ok: false, error: "UI help paragraphs must be an array of strings" };
        }
        ui.help = {
            title: typeof raw.help.title === "string" ? raw.help.title : undefined,
            label: typeof raw.help.label === "string" ? raw.help.label : undefined,
            paragraphs: raw.help.paragraphs.slice(),
        };
    }
    return { ok: true, ui };
}
export function resolveUiPath(context, path) {
    if (!path)
        return undefined;
    let cur = context;
    for (const part of String(path).split(".")) {
        if (cur == null)
            return undefined;
        if (Array.isArray(cur) && /^\d+$/.test(part))
            cur = cur[Number(part)];
        else
            cur = cur[part];
    }
    return cur;
}
function isPresent(value) {
    if (value === null || value === undefined || value === "" || value === false || value === 0)
        return false;
    if (Array.isArray(value))
        return value.length > 0;
    return true;
}
export function testUiCondition(cond, context) {
    if (cond === undefined || cond === null)
        return false;
    if (typeof cond === "boolean")
        return cond;
    if (!isRecord(cond))
        return !!cond;
    if ("not" in cond)
        return !testUiCondition(cond.not, context);
    if ("all" in cond)
        return Array.isArray(cond.all) && cond.all.every((c) => testUiCondition(c, context));
    if ("any" in cond)
        return Array.isArray(cond.any) && cond.any.some((c) => testUiCondition(c, context));
    if ("none" in cond)
        return Array.isArray(cond.none) && !cond.none.some((c) => testUiCondition(c, context));
    if ("path" in cond) {
        const value = resolveUiPath(context, String(cond.path));
        if ("truthy" in cond) {
            const present = isPresent(value);
            return cond.truthy ? present : !present;
        }
        if ("equalsPath" in cond)
            return value === resolveUiPath(context, String(cond.equalsPath));
        if ("equals" in cond)
            return value === resolveUiValue(cond.equals, context);
        if ("notEquals" in cond)
            return value !== resolveUiValue(cond.notEquals, context);
        if ("gt" in cond)
            return Number(value) > Number(resolveUiValue(cond.gt, context));
        if ("gte" in cond)
            return Number(value) >= Number(resolveUiValue(cond.gte, context));
        if ("lt" in cond)
            return Number(value) < Number(resolveUiValue(cond.lt, context));
        return isPresent(value);
    }
    return false;
}
export function resolveUiValue(value, context) {
    if (value === null || value === undefined)
        return value;
    if (typeof value !== "object")
        return value;
    if (Array.isArray(value))
        return value.map((item) => resolveUiValue(item, context));
    if (!isRecord(value))
        return value;
    if ("path" in value) {
        let resolved = resolveUiPath(context, String(value.path));
        if ((resolved === undefined || resolved === null || resolved === "") && "default" in value) {
            resolved = resolveUiValue(value.default, context);
        }
        return resolved;
    }
    if ("when" in value && ("then" in value || "else" in value)) {
        return resolveUiValue(testUiCondition(value.when, context) ? value.then : value.else, context);
    }
    if ("concat" in value) {
        if (!Array.isArray(value.concat))
            return "";
        return value.concat.map((item) => {
            const resolved = resolveUiValue(item, context);
            return resolved == null ? "" : String(resolved);
        }).join("");
    }
    if ("count" in value) {
        const list = typeof value.count === "string" ? resolveUiPath(context, value.count) : resolveUiValue(value.count, context);
        return Array.isArray(list) ? list.length : 0;
    }
    if ("coalesce" in value) {
        if (!Array.isArray(value.coalesce))
            return undefined;
        for (const item of value.coalesce) {
            const resolved = resolveUiValue(item, context);
            if (isPresent(resolved))
                return resolved;
        }
        return undefined;
    }
    if ("switch" in value && isRecord(value.switch)) {
        const spec = value.switch;
        const key = resolveUiValue(spec.value !== undefined ? spec.value : { path: spec.path }, context);
        const cases = isRecord(spec.cases) ? spec.cases : {};
        if (Object.prototype.hasOwnProperty.call(cases, String(key)))
            return resolveUiValue(cases[String(key)], context);
        return "default" in spec ? resolveUiValue(spec.default, context) : undefined;
    }
    return value;
}
export function uiText(value, context) {
    const resolved = resolveUiValue(value, context);
    if (resolved === null || resolved === undefined)
        return "";
    return String(resolved);
}
export function uiBool(value, context) {
    if (typeof value === "boolean")
        return value;
    if (value === undefined || value === null)
        return false;
    if (isRecord(value)) {
        if ("all" in value || "any" in value || "none" in value || "not" in value)
            return testUiCondition(value, context);
        if ("path" in value) {
            const conditionKeys = ["truthy", "equals", "equalsPath", "notEquals", "gt", "gte", "lt"];
            if (conditionKeys.some((k) => k in value))
                return testUiCondition(value, context);
            return isPresent(resolveUiValue(value, context));
        }
        if ("when" in value && !("then" in value) && !("else" in value))
            return testUiCondition(value, context);
        return isPresent(resolveUiValue(value, context));
    }
    return !!resolveUiValue(value, context);
}
