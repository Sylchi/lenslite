import { mergeProps, splitProps } from "solid-js";
import { Popover as PopoverPrimitive } from "@kobalte/core/popover";
import { cx } from "@/lib/cva";
export const PopoverPortal = PopoverPrimitive.Portal;
export const Popover = (props) => {
    const merge = mergeProps({ gutter: 6 }, props);
    return <PopoverPrimitive data-slot="popover" {...merge}/>;
};
export const PopoverTrigger = (props) => {
    return <PopoverPrimitive.Trigger data-slot="popover-trigger" {...props}/>;
};
export const PopoverContent = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<PopoverPrimitive.Content data-slot="popover-content" class={cx("bg-popover text-popover-foreground data-[expanded]:animate-in data-[closed]:animate-out data-[closed]:fade-out-0 data-[expanded]:fade-in-0 data-[closed]:zoom-out-95 data-[expanded]:zoom-in-95 z-50 w-72 origin-(--kb-popover-content-transform-origin) rounded-md border border-border p-3 shadow-xl outline-none", props.class)} {...rest}/>);
};
export const PopoverArrow = (props) => <PopoverPrimitive.Arrow {...props}/>;
