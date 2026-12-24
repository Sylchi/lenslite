import { splitProps } from "solid-js";
import { SegmentedControl as SegmentedControlPrimitive } from "@kobalte/core/segmented-control";
import { cx } from "@/lib/cva";
export const SegmentedControl = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<SegmentedControlPrimitive data-slot="segmented-control" class={cx("group/segmented-control flex flex-col gap-2", props.class)} {...rest}/>);
};
export const SegmentedControlItemInput = (props) => {
    return (<SegmentedControlPrimitive.ItemInput data-slot="segmented-control-item-input" {...props}/>);
};
export const SegmentedControlItemLabel = (props) => {
    const [, rest] = splitProps(props, [
        "class",
    ]);
    return (<SegmentedControlPrimitive.ItemLabel data-slot="segmented-control-item-label" class={cx("text-foreground dark:text-muted-foreground dark:data-[checked]:text-foreground relative flex flex-nowrap place-content-center px-2 py-1 text-sm font-medium whitespace-nowrap transition-[color,opacity] select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50", props.class)} {...rest}/>);
};
export const SegmentedControlIndicator = (props) => {
    const [, rest] = splitProps(props, [
        "class",
    ]);
    return (<SegmentedControlPrimitive.Indicator data-slot="segmented-control-indicator" class={cx("bg-background dark:border-input dark:bg-input/30 absolute top-[3px] left-[3px] rounded-md border border-transparent shadow-sm transition-[width,height,transform]", "group-[[data-invalid]]/segmented-control:border-destructive dark:group-[[data-invalid]]/segmented-control:border-destructive", props.class)} {...rest}/>);
};
export const SegmentedControlItem = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<SegmentedControlPrimitive.Item data-slot="segmented-control-item" class={cx("relative", "not-first-of-type:before:bg-input not-first-of-type:before:absolute not-first-of-type:before:inset-0 not-first-of-type:before:transition-opacity not-first-of-type:before:duration-200 not-first-of-type:before:content-['']", "group-[[aria-orientation=horizontal]]/segmented-control:not-first-of-type:before:inset-x-0 group-[[aria-orientation=horizontal]]/segmented-control:not-first-of-type:before:inset-y-2 group-[[aria-orientation=horizontal]]/segmented-control:not-first-of-type:before:w-px group-[[aria-orientation=horizontal]]/segmented-control:not-first-of-type:before:translate-x-[calc(-1*1px/2)]", "group-[[aria-orientation=vertical]]/segmented-control:not-first-of-type:before:inset-x-2 group-[[aria-orientation=vertical]]/segmented-control:not-first-of-type:before:inset-y-0 group-[[aria-orientation=vertical]]/segmented-control:not-first-of-type:before:h-px group-[[aria-orientation=vertical]]/segmented-control:not-first-of-type:before:translate-y-[calc(-1*1px/2)]", "has-[[data-slot=segmented-control-item-input]:checked]:before:opacity-0 has-[[data-slot=segmented-control-item-input]:checked]:[&+::before]:opacity-0", props.class)} {...rest}/>);
};
export const SegmentedControlList = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<div data-slot="segmented-control-list" role="presentation" class={cx("bg-muted text-muted-foreground relative h-full w-fit rounded-lg", "has-[[data-slot=segmented-control-item-input]:focus-visible]:[&_[data-slot=segmented-control-indicator]]:ring-ring/50 has-[[data-slot=segmented-control-item-input]:focus-visible]:[&_[data-slot=segmented-control-indicator]]:outline-ring has-[[data-slot=segmented-control-item-input]:focus-visible]:[&_[data-slot=segmented-control-indicator]]:ring-[3px] has-[[data-slot=segmented-control-item-input]:focus-visible]:[&_[data-slot=segmented-control-indicator]]:outline-1", "group-[[data-invalid]]/segmented-control:has-[[data-slot=segmented-control-item-input]:focus-visible]:[&_[data-slot=segmented-control-indicator]]:ring-destructive/20 dark:group-[[data-invalid]]/segmented-control:has-[[data-slot=segmented-control-item-input]:focus-visible]:[&_[data-slot=segmented-control-indicator]]:ring-destructive/40", props.class)} {...rest}/>);
};
export const SegmentedControlItems = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<div data-slot="segmented-control-items" role="presentation" class={cx("inline-flex list-none p-[3px] group-[[aria-orientation=vertical]]/segmented-control:flex-col", props.class)} {...rest}/>);
};
export const SegmentedControlLabel = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<SegmentedControlPrimitive.Label data-slot="segmented-control-label" class={cx("data-[invalid]:text-destructive text-sm font-medium select-none", props.class)} {...rest}/>);
};
export const SegmentedControlDescription = (props) => {
    const [, rest] = splitProps(props, [
        "class",
    ]);
    return (<SegmentedControlPrimitive.Description data-slot="segmented-control-description" class={cx("text-muted-foreground text-sm", props.class)} {...rest}/>);
};
export const SegmentedControlItemDescription = (props) => {
    const [, rest] = splitProps(props, [
        "class",
    ]);
    return (<SegmentedControlPrimitive.ItemDescription data-slot="segmented-control-item-description" class={cx("text-muted-foreground text-sm", props.class)} {...rest}/>);
};
export const SegmentedControlErrorMessage = (props) => {
    const [, rest] = splitProps(props, [
        "class",
    ]);
    return (<SegmentedControlPrimitive.ErrorMessage data-slot="segmented-control-error-message" class={cx("text-destructive text-sm", props.class)} {...rest}/>);
};
