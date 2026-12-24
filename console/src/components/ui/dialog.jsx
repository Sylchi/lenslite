import { Show, mergeProps, splitProps } from "solid-js";
import { Dialog as DialogPrimitive, CloseButton as DialogCloseButtonPrimitive, Content as DialogContentPrimitive, Description as DialogDescriptionPrimitive, Overlay as DialogOverlayPrimitive, Portal as DialogPortalPrimitive, Title as DialogTitlePrimitive, Trigger as DialogTriggerPrimitive, } from "@kobalte/core/dialog";
import { cx } from "@/lib/cva";
export const DialogPortal = DialogPortalPrimitive;
/* Overlay stacking layers. Shell-owned dialogs sit above app dialogs,
 * previews and toasts; identity verification is always topmost. Keep these
 * as static Tailwind classes so they are emitted by the compiler. */
export const DIALOG_LAYER_Z = {
    base: "z-50",
    overlay: "z-[130]",
    raised: "z-[180]",
    top: "z-[200]",
};
export function dialogLayerZ(layer) {
    return DIALOG_LAYER_Z[String(layer || "base")] || DIALOG_LAYER_Z.base;
}
export const Dialog = (props) => {
    return <DialogPrimitive data-slot="dialog" {...props}/>;
};
export const DialogTrigger = (props) => {
    return <DialogTriggerPrimitive data-slot="dialog-trigger" {...props}/>;
};
export const DialogCloseButton = (props) => {
    return <DialogCloseButtonPrimitive data-slot="dialog-close" {...props}/>;
};
export const DialogContent = (props) => {
    const merge = mergeProps({
        showCloseButton: true,
        layer: "base",
    }, props);
    const [, rest] = splitProps(merge, ["class", "children", "showCloseButton", "layer"]);
    const z = () => dialogLayerZ(props.layer);
    return (<DialogPortalPrimitive>
      <DialogOverlayPrimitive data-slot="dialog-overlay" class={cx("data-[expanded]:animate-in data-[closed]:animate-out data-[closed]:fade-out-0 data-[expanded]:fade-in-0 fixed inset-0 bg-black/50", z())}/>
      <DialogContentPrimitive role="dialog" data-slot="dialog-content" class={cx("bg-background data-[expanded]:animate-in data-[closed]:animate-out data-[closed]:fade-out-0 data-[expanded]:fade-in-0 data-[closed]:zoom-out-95 data-[expanded]:zoom-in-95 fixed top-[50%] left-[50%] grid w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] gap-4 rounded-lg border p-6 shadow-lg duration-200 sm:max-w-lg", z(), props.class)} {...rest}>
        {props.children}
        <Show when={props.showCloseButton}>
          <DialogCloseButtonPrimitive aria-label="Close" class="focus-visible:ring-ring absolute top-4 right-4 rounded-xs opacity-70 transition-[opacity,box-shadow] duration-200 hover:opacity-100 focus-visible:ring-2 focus-visible:outline-none [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4">
            <svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24">
              <path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="M18 6L6 18M6 6l12 12"/>
            </svg>
          </DialogCloseButtonPrimitive>
        </Show>
      </DialogContentPrimitive>
    </DialogPortalPrimitive>);
};
export const DialogHeader = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<div data-slot="dialog-header" class={cx("flex flex-col gap-2 text-center sm:text-left", props.class)} {...rest}/>);
};
export const DialogFooter = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<div data-slot="dialog-footer" class={cx("flex flex-col-reverse gap-2 sm:flex-row sm:justify-end", props.class)} {...rest}/>);
};
export const DialogTitle = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<DialogTitlePrimitive data-slot="dialog-title" class={cx("text-lg leading-none font-semibold", props.class)} {...rest}/>);
};
export const DialogDescription = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<DialogDescriptionPrimitive data-slot="dialog-description" class={cx("text-muted-foreground text-sm", props.class)} {...rest}/>);
};
