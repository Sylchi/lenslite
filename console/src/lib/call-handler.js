// https://github.com/kobaltedev/kobalte/blob/main/packages/utils/src/assertion.ts
// https://github.com/kobaltedev/kobalte/blob/main/packages/utils/src/events.ts
// Function assertions
export const isFunction = (value) => typeof value === "function";
/** Call a JSX.EventHandlerUnion with the event. */
export const callHandler = (event, handler) => {
    if (handler) {
        if (isFunction(handler)) {
            handler(event);
        }
        else {
            handler[0](handler[1], event);
        }
    }
    return event.defaultPrevented;
};
