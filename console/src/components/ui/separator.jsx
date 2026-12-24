import { splitProps } from "solid-js";
import { Root as SeparatorPrimitive } from "@kobalte/core/separator";
import { cx } from "@/lib/cva";
export const Separator = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<SeparatorPrimitive data-slot="separator" class={cx("bg-border shrink-0 border-none data-[orientation=horizontal]:h-px data-[orientation=horizontal]:w-full data-[orientation=vertical]:h-full data-[orientation=vertical]:w-px", props.class)} {...rest}/>);
};
