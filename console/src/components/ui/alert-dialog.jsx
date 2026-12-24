import { splitProps } from "solid-js";
import { AlertDialog as AlertDialogPrimitive, CloseButton as AlertDialogCloseButtonPrimitive, Content as AlertDialogContentPrimitive, Description as AlertDialogDescriptionPrimitive, Overlay as AlertDialogOverlayPrimitive, Portal as AlertDialogPortalPrimitive, Title as AlertDialogTitlePrimitive, Trigger as AlertDialogTriggerPrimitive, } from "@kobalte/core/alert-dialog";
import { cx } from "@/lib/cva";
import { buttonVariants } from "./button";
import { dialogLayerZ } from "./dialog";
export const AlertDialogPortal = AlertDialogPortalPrimitive;
export const AlertDialog = (props) => {
    return <AlertDialogPrimitive data-slot="alert-dialog" {...props}/>;
};
export const AlertDialogTrigger = (props) => {
    return (<AlertDialogTriggerPrimitive data-slot="alert-dialog-trigger" {...props}/>);
};
export const AlertDialogOverlay = (props) => {
    const [local, rest] = splitProps(props, ["class", "layer"]);
    return (<AlertDialogOverlayPrimitive data-slot="alert-dialog-overlay" class={cx("data-[expanded]:animate-in data-[closed]:animate-out data-[closed]:fade-out-0 data-[expanded]:fade-in-0 fixed inset-0 bg-black/50", dialogLayerZ(local.layer), local.class)} {...rest}/>);
};
export const AlertDialogContent = (props) => {
    const [local, rest] = splitProps(props, ["class", "layer"]);
    const z = () => dialogLayerZ(local.layer);
    return (<AlertDialogPortalPrimitive>
      <AlertDialogOverlay layer={local.layer}/>
      <AlertDialogContentPrimitive role="alertdialog" data-slot="alert-dialog-content" class={cx("bg-background data-[expanded]:animate-in data-[closed]:animate-out data-[closed]:fade-out-0 data-[expanded]:fade-in-0 data-[closed]:zoom-out-95 data-[expanded]:zoom-in-95 fixed top-[50%] left-[50%] grid w-full max-w-[calc(100%-2rem)] translate-x-[-50%] translate-y-[-50%] gap-4 rounded-lg border p-6 shadow-lg duration-200 sm:max-w-lg", z(), local.class)} {...rest}/>
    </AlertDialogPortalPrimitive>);
};
export const AlertDialogHeader = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<div data-slot="alert-dialog-header" class={cx("flex flex-col gap-2 text-center sm:text-left", props.class)} {...rest}/>);
};
export const AlertDialogFooter = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<div data-slot="alert-dialog-footer" class={cx("flex flex-col-reverse gap-2 sm:flex-row sm:justify-end", props.class)} {...rest}/>);
};
export const AlertDialogTitle = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<AlertDialogTitlePrimitive data-slot="alert-dialog-title" class={cx("text-lg font-semibold", props.class)} {...rest}/>);
};
export const AlertDialogDescription = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<AlertDialogDescriptionPrimitive data-slot="alert-dialog-description" class={cx("text-muted-foreground text-sm", props.class)} {...rest}/>);
};
export const AlertDialogAction = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<AlertDialogCloseButtonPrimitive class={buttonVariants({
            class: props.class,
        })} {...rest}/>);
};
export const AlertDialogCancel = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<AlertDialogCloseButtonPrimitive class={buttonVariants({
            class: props.class,
            variant: "outline",
        })} {...rest}/>);
};
