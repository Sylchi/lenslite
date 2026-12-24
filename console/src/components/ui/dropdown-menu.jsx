import { mergeProps, splitProps } from "solid-js";
import { DropdownMenu as DropdownMenuPrimitive } from "@kobalte/core/dropdown-menu";
import { cx } from "@/lib/cva";
export const DropdownMenuPortal = DropdownMenuPrimitive.Portal;
export const DropdownMenu = (props) => {
    const merge = mergeProps({
        gutter: 4,
    }, props);
    return <DropdownMenuPrimitive data-slot="dropdown-menu" {...merge}/>;
};
export const DropdownMenuTrigger = (props) => {
    return (<DropdownMenuPrimitive.Trigger data-slot="dropdown-menu-trigger" {...props}/>);
};
export const DropdownMenuGroup = (props) => {
    return (<DropdownMenuPrimitive.Group data-slot="dropdown-menu-group" {...props}/>);
};
export const DropdownMenuSub = (props) => {
    return <DropdownMenuPrimitive.Sub data-slot="dropdown-menu-sub" {...props}/>;
};
export const DropdownMenuRadioGroup = (props) => {
    return (<DropdownMenuPrimitive.RadioGroup data-slot="dropdown-menu-radio-group" {...props}/>);
};
export const DropdownMenuSubTrigger = (props) => {
    const [, rest] = splitProps(props, [
        "class",
        "children",
        "inset",
    ]);
    return (<DropdownMenuPrimitive.SubTrigger data-slot="dropdown-menu-sub-trigger" data-inset={props.inset} class={cx("data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground data-[expanded]:bg-accent data-[expanded]:text-accent-foreground flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-hidden select-none data-[inset]:pl-8 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4", props.class)} {...rest}>
      {props.children}
      <svg xmlns="http://www.w3.org/2000/svg" class="ml-auto" viewBox="0 0 24 24">
        <path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="m9 18l6-6l-6-6"/>
      </svg>
    </DropdownMenuPrimitive.SubTrigger>);
};
export const DropdownMenuSubContent = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<DropdownMenuPrimitive.SubContent data-slot="dropdown-menu-sub-content" class={cx("bg-popover text-popover-foreground data-[expanded]:animate-in data-[closed]:animate-out data-[closed]:fade-out-0 data-[expanded]:fade-in-0 data-[closed]:zoom-out-95 data-[expanded]:zoom-in-95 z-50 min-w-[8rem] origin-(--kb-menu-content-transform-origin) overflow-hidden rounded-md border p-1 shadow-lg outline-none", "[[data-popper-positioner][style*='--kb-popper-content-transform-origin:_top']>[data-slot=dropdown-menu-sub-content]]:slide-in-from-top-2 [[data-popper-positioner][style*='--kb-popper-content-transform-origin:_bottom']>[data-slot=dropdown-menu-sub-content]]:slide-in-from-bottom-2 [[data-popper-positioner][style*='--kb-popper-content-transform-origin:_left']>[data-slot=dropdown-menu-sub-content]]:slide-in-from-left-2 [[data-popper-positioner][style*='--kb-popper-content-transform-origin:_right']>[data-slot=dropdown-menu-sub-content]]:slide-in-from-right-2", props.class)} {...rest}/>);
};
export const DropdownMenuContent = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<DropdownMenuPrimitive.Content data-slot="dropdown-menu-content" class={cx("bg-popover text-popover-foreground data-[expanded]:animate-in data-[closed]:animate-out data-[closed]:fade-out-0 data-[expanded]:fade-in-0 data-[closed]:zoom-out-95 data-[expanded]:zoom-in-95 z-50 min-w-[8rem] origin-(--kb-menu-content-transform-origin) overflow-x-hidden overflow-y-auto rounded-md border p-1 shadow-md outline-none", "[[data-popper-positioner][style*='--kb-popper-content-transform-origin:_top']>[data-slot=dropdown-menu-content]]:slide-in-from-top-2 [[data-popper-positioner][style*='--kb-popper-content-transform-origin:_bottom']>[data-slot=dropdown-menu-content]]:slide-in-from-bottom-2 [[data-popper-positioner][style*='--kb-popper-content-transform-origin:_left']>[data-slot=dropdown-menu-content]]:slide-in-from-left-2 [[data-popper-positioner][style*='--kb-popper-content-transform-origin:_right']>[data-slot=dropdown-menu-content]]:slide-in-from-right-2", props.class)} {...rest}/>);
};
export const DropdownMenuItem = (props) => {
    const [, rest] = splitProps(props, [
        "class",
        "inset",
        "variant",
    ]);
    return (<DropdownMenuPrimitive.Item data-slot="dropdown-menu-item" data-inset={props.inset} data-variant={props.variant} class={cx("data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground data-[variant=destructive]:text-destructive data-[variant=destructive]:data-[highlighted]:bg-destructive/10 dark:data-[variant=destructive]:data-[highlighted]:bg-destructive/20 data-[variant=destructive]:data-[highlighted]:text-destructive data-[variant=destructive]:*:[svg]:!text-destructive [&_svg:not([class*='text-'])]:text-muted-foreground relative flex cursor-default items-center gap-2 rounded-sm px-2 py-1.5 text-sm outline-hidden select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 data-[inset]:pl-8 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4", props.class)} {...rest}/>);
};
export const DropdownMenuCheckboxItem = (props) => {
    const [, rest] = splitProps(props, [
        "class",
        "children",
    ]);
    return (<DropdownMenuPrimitive.CheckboxItem data-slot="dropdown-menu-checkbox-item" class={cx("data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground relative flex cursor-default items-center gap-2 rounded-sm py-1.5 pr-2 pl-8 text-sm outline-hidden select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4", props.class)} {...rest}>
      <span class="pointer-events-none absolute left-2 flex size-3.5 items-center justify-center">
        <DropdownMenuPrimitive.ItemIndicator as="svg" xmlns="http://www.w3.org/2000/svg" class="size-4" viewBox="0 0 24 24">
          <path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M20 6L9 17l-5-5"/>
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      {props.children}
    </DropdownMenuPrimitive.CheckboxItem>);
};
export const DropdownMenuRadioItem = (props) => {
    const [, rest] = splitProps(props, [
        "class",
        "children",
    ]);
    return (<DropdownMenuPrimitive.RadioItem data-slot="dropdown-menu-radio-item" class={cx("data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground relative flex cursor-default items-center gap-2 rounded-sm py-1.5 pr-2 pl-8 text-sm outline-hidden select-none data-[disabled]:pointer-events-none data-[disabled]:opacity-50 [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4", props.class)} {...rest}>
      <span class="pointer-events-none absolute left-2 flex size-3.5 items-center justify-center">
        <DropdownMenuPrimitive.ItemIndicator as="svg" xmlns="http://www.w3.org/2000/svg" class="size-2" viewBox="0 0 24 24">
          <circle cx="12" cy="12" r="10" fill="currentColor" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2"/>
        </DropdownMenuPrimitive.ItemIndicator>
      </span>
      {props.children}
    </DropdownMenuPrimitive.RadioItem>);
};
export const DropdownMenuGroupLabel = (props) => {
    const [, rest] = splitProps(props, [
        "class",
        "inset",
    ]);
    return (<DropdownMenuPrimitive.GroupLabel as="div" data-slot="dropdown-menu-group-label" data-inset={props.inset} class={cx("text-foreground my-1.5 px-2 text-sm font-medium data-[inset]:pl-8", props.class)} {...rest}/>);
};
export const DropdownMenuItemLabel = (props) => {
    const [, rest] = splitProps(props, [
        "class",
        "inset",
    ]);
    return (<DropdownMenuPrimitive.ItemLabel data-slot="dropdown-menu-item-label" data-inset={props.inset} class={cx("text-foreground px-2 py-1.5 text-sm font-medium data-[inset]:pl-8", props.class)} {...rest}/>);
};
export const DropdownMenuSeparator = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<DropdownMenuPrimitive.Separator data-slot="dropdown-menu-separator" class={cx("bg-border -mx-1 my-1 h-px", props.class)} {...rest}/>);
};
export const DropdownMenuShortcut = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<span data-slot="dropdown-menu-shortcut" class={cx("text-muted-foreground ml-auto text-xs tracking-widest", props.class)} {...rest}/>);
};
