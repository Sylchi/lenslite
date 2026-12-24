import { mergeProps, splitProps } from "solid-js";
import { Tooltip as TooltipPrimitive } from "@kobalte/core/tooltip";
import { cx } from "@/lib/cva";
export const TooltipPortal = TooltipPrimitive.Portal;
export const Tooltip = (props) => {
    const merge = mergeProps({
        closeDelay: 0,
        openDelay: 0,
        placement: "top",
    }, props);
    return <TooltipPrimitive data-slot="tooltip" {...merge}/>;
};
export const TooltipTrigger = (props) => {
    return <TooltipPrimitive.Trigger data-slot="tooltip-trigger" {...props}/>;
};
export const TooltipContent = (props) => {
    const [, rest] = splitProps(props, [
        "class",
        "children",
    ]);
    return (<TooltipPrimitive.Content data-slot="tooltip-content" class={cx("bg-primary text-primary-foreground animate-in fade-in-0 zoom-in-95 data-[closed]:animate-out data-[closed]:fade-out-0 data-[closed]:zoom-out-95 z-50 w-fit origin-(--kb-tooltip-content-transform-origin) rounded-md px-3 py-1.5 text-xs text-balance", "[[data-popper-positioner][style*='--kb-popper-content-transform-origin:_top']>[data-slot=tooltip-content]]:slide-in-from-top-2 [[data-popper-positioner][style*='--kb-popper-content-transform-origin:_bottom']>[data-slot=tooltip-content]]:slide-in-from-bottom-2 [[data-popper-positioner][style*='--kb-popper-content-transform-origin:_left']>[data-slot=tooltip-content]]:slide-in-from-left-2 [[data-popper-positioner][style*='--kb-popper-content-transform-origin:_right']>[data-slot=tooltip-content]]:slide-in-from-right-2", props.class)} {...rest}>
      <TooltipPrimitive.Arrow style={{
            height: "calc(var(--spacing) * 4)",
            width: "calc(var(--spacing) * 4)",
        }}/>
      {props.children}
    </TooltipPrimitive.Content>);
};
