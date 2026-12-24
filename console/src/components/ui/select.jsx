import { mergeProps, splitProps } from "solid-js";
import { Select as SelectPrimitive } from "@kobalte/core/select";
import { cx } from "@/lib/cva";
export const SelectPortal = SelectPrimitive.Portal;
export const HiddenSelect = SelectPrimitive.HiddenSelect;
export const Select = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<SelectPrimitive data-slot="select" class={cx("space-y-2", props.class)} {...rest}/>);
};
export const SelectValue = (props) => {
    return <SelectPrimitive.Value data-slot="select-value" {...props}/>;
};
export const SelectTrigger = (props) => {
    const merge = mergeProps({ size: "default" }, props);
    const [, rest] = splitProps(merge, ["class", "size", "children"]);
    return (<SelectPrimitive.Trigger data-slot="select-trigger" data-size={props.size} class={cx("border-input data-[placeholder]:text-muted-foreground [&_svg:not([class*='text-'])]:text-muted-foreground focus-visible:border-ring focus-visible:ring-ring/50 data-[invalid]:ring-destructive/20 dark:data-[invalid]:ring-destructive/40 data-[invalid]:border-destructive dark:bg-input/30 dark:hover:bg-input/50 flex w-fit items-center justify-between gap-2 rounded-md border bg-transparent px-3 py-2 text-sm whitespace-nowrap shadow-xs transition-[color,box-shadow] outline-none focus-visible:ring-[3px] disabled:cursor-not-allowed disabled:opacity-50 data-[size=default]:h-9 data-[size=sm]:h-8 *:data-[slot=select-value]:line-clamp-1 *:data-[slot=select-value]:flex *:data-[slot=select-value]:items-center *:data-[slot=select-value]:gap-2 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4", props.class)} {...rest}>
      {props.children}
      <SelectPrimitive.Icon class="size-4 opacity-50" as={(props) => (<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" {...props}>
            <path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="m6 9l6 6l6-6"/>
          </svg>)}/>
    </SelectPrimitive.Trigger>);
};
export const SelectContent = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<SelectPrimitive.Content data-slot="select-content" class={cx("bg-popover text-popover-foreground data-[expanded]:animate-in data-[closed]:animate-out data-[closed]:fade-out-0 data-[expanded]:fade-in-0 data-[closed]:zoom-out-95 data-[expanded]:zoom-in-95 relative z-50 min-w-[8rem] origin-(--kb-select-content-transform-origin) overflow-x-hidden overflow-y-auto rounded-md border shadow-md", "[[data-popper-positioner][style*='--kb-popper-content-transform-origin:_top']>[data-slot=select-content]]:slide-in-from-top-2 [[data-popper-positioner][style*='--kb-popper-content-transform-origin:_bottom']>[data-slot=select-content]]:slide-in-from-bottom-2 [[data-popper-positioner][style*='--kb-popper-content-transform-origin:_left']>[data-slot=select-content]]:slide-in-from-left-2 [[data-popper-positioner][style*='--kb-popper-content-transform-origin:_right']>[data-slot=select-content]]:slide-in-from-right-2", props.class)} {...rest}>
      <SelectPrimitive.Listbox class="p-1 outline-none"/>
    </SelectPrimitive.Content>);
};
export const SelectItem = (props) => {
    const [, rest] = splitProps(props, ["class", "children"]);
    return (<SelectPrimitive.Item data-slot="select-item" class={cx("focus:bg-accent focus:text-accent-foreground [&_svg:not([class*='text-'])]:text-muted-foreground relative flex w-full cursor-default items-center justify-between gap-2 rounded-sm px-2 py-1.5 text-sm outline-hidden select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4 *:[span]:last:flex *:[span]:last:items-center *:[span]:last:gap-2", props.class)} {...rest}>
      <SelectPrimitive.ItemLabel>
        {props.children}
      </SelectPrimitive.ItemLabel>
      <SelectPrimitive.ItemIndicator class="size-3.5" as={(props) => (<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" {...props}>
            <path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M20 6L9 17l-5-5"/>
          </svg>)}/>
    </SelectPrimitive.Item>);
};
export const SelectSection = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<SelectPrimitive.Section data-slot="select-section" class={cx("text-muted-foreground px-2 py-1.5 text-xs", props.class)} {...rest}/>);
};
export const SelectDescription = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<SelectPrimitive.Description data-slot="select-description" class={cx("text-muted-foreground text-sm data-[disabled]:opacity-50", props.class)} {...rest}/>);
};
export const SelectLabel = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<SelectPrimitive.Label data-slot="select-label" class={cx("flex items-center gap-2 text-sm leading-none font-medium select-none data-[disabled]:pointer-events-none data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50", props.class)} {...rest}/>);
};
export const SelectErrorMessage = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<SelectPrimitive.ErrorMessage data-slot="select-errormessage" class={cx("text-destructive text-sm data-[disabled]:opacity-50", props.class)} {...rest}/>);
};
