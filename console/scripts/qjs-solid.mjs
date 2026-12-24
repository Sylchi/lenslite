export function createSignal(initial) {
    let value = initial;
    return [() => value, (next) => { value = typeof next === "function" ? next(value) : next; }];
}
