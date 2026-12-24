import { splitProps } from "solid-js";
import { Collapsible as CollapsiblePrimitive } from "@kobalte/core/collapsible";
import { cx } from "@/lib/cva";
export const Collapsible = (props) => {
    return <CollapsiblePrimitive data-slot="collapsible" {...props}/>;
};
export const CollapsibleTrigger = (props) => {
    return (<CollapsiblePrimitive.Trigger data-slot="collapsible-trigger" {...props}/>);
};
export const CollapsibleContent = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<CollapsiblePrimitive.Content data-slot="collapsible-content" class={cx("data-[closed]:animate-collapsible-up data-[expanded]:animate-collapsible-down overflow-hidden", props.class)} {...rest}/>);
};
