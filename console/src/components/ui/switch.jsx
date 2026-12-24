import { splitProps } from "solid-js";
import { Switch as SwitchPrimitive } from "@kobalte/core/switch";
import { cx } from "@/lib/cva";
export const Switch = (props) => {
    return <SwitchPrimitive data-slot="switch" {...props}/>;
};
export const SwitchControl = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<SwitchPrimitive.Control data-slot="switch-control" class={cx("bg-input inline-flex h-4.5 w-8 items-center rounded-full border border-transparent shadow-xs transition-all", "data-[checked]:bg-primary", "peer-focus-visible/switch-input:border-ring peer-focus-visible/switch-input:ring-ring/50 peer-focus-visible/switch-input:ring-[3px]", "data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50", props.class)} {...rest}/>);
};
export const SwitchThumb = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<SwitchPrimitive.Thumb data-slot="switch-thumb" class={cx("bg-background dark:bg-foreground pointer-events-none size-4 rounded-full transition-transform data-[checked]:translate-x-[calc(100%-2px)]", "dark:data-[checked]:bg-primary-foreground dark:bg-foreground", props.class)} {...rest}/>);
};
export const SwitchInput = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<SwitchPrimitive.Input data-slot="switch-input" class={cx("peer/switch-input", props.class)} {...rest}/>);
};
export const SwitchLabel = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<SwitchPrimitive.Label data-slot="switch-label" class={cx("text-sm font-medium select-none", "data-[disabled]:pointer-events-none data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50", "data-[invalid]:text-destructive", props.class)} {...rest}/>);
};
export const SwitchErrorMessage = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<SwitchPrimitive.ErrorMessage data-slot="switch-error-message" class={cx("text-destructive text-sm", props.class)} {...rest}/>);
};
export const SwitchDescription = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<SwitchPrimitive.Description data-slot="switch-description" class={cx("text-muted-foreground text-sm", props.class)} {...rest}/>);
};
