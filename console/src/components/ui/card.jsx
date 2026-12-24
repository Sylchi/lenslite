import { splitProps } from "solid-js";
import { cx } from "@/lib/cva";
export const Card = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<div data-slot="card" class={cx("bg-card text-card-foreground flex flex-col gap-6 rounded-xl border py-6 shadow-sm", props.class)} {...rest}/>);
};
export const CardHeader = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<div data-slot="card-header" class={cx("@container/card-header flex flex-col gap-1.5 px-6 [.border-b]:pb-6 sm:has-data-[slot=card-action]:grid sm:has-data-[slot=card-action]:auto-rows-min sm:has-data-[slot=card-action]:grid-cols-[1fr_auto] sm:has-data-[slot=card-action]:items-start", props.class)} {...rest}/>);
};
export const CardTitle = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<div data-slot="card-title" class={cx("leading-none font-semibold", props.class)} {...rest}/>);
};
export const CardDescription = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<div data-slot="card-description" class={cx("text-muted-foreground text-sm", props.class)} {...rest}/>);
};
export const CardAction = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<div data-slot="card-action" class={cx("flex w-full flex-wrap items-center gap-1.5 sm:col-start-2 sm:row-span-2 sm:row-start-1 sm:w-auto sm:justify-self-end", props.class)} {...rest}/>);
};
export const CardContent = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<div data-slot="card-content" class={cx("px-6", props.class)} {...rest}/>);
};
export const CardFooter = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<div data-slot="card-footer" class={cx("flex items-center px-6 [.border-t]:pt-6", props.class)} {...rest}/>);
};
