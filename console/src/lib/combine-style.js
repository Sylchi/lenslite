// https://github.com/solidjs-community/solid-primitives/blob/main/packages/props/src/combineProps.ts
const extractCSSregex = /((?:--)?(?:\w+-?)+)\s*:\s*([^;]*)/g;
export function stringStyleToObject(style) {
    const object = {};
    let match;
    while ((match = extractCSSregex.exec(style))) {
        object[match[1]] = match[2];
    }
    return object;
}
export function combineStyle(a, b) {
    if (typeof a === "string") {
        if (typeof b === "string")
            return `${a};${b}`;
        a = stringStyleToObject(a);
    }
    else if (typeof b === "string") {
        b = stringStyleToObject(b);
    }
    return { ...a, ...b };
}
