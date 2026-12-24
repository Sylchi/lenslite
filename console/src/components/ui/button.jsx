import { splitProps } from "solid-js";
import { Root as ButtonPrimitive } from "@kobalte/core/button";
import { cva } from "@/lib/cva";
export const buttonVariants = cva({
    base: [
        "inline-flex items-center justify-center gap-1.5 whitespace-nowrap rounded-lg text-[12.5px] font-medium transition-colors duration-150 [&_svg:not([class*=size-])]:size-4 shrink-0 outline-none",
        "disabled:pointer-events-none disabled:opacity-45",
        "[&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg]:transition-none",
        "focus-visible:ring-2 focus-visible:ring-ring/60",
        "aria-[invalid]:ring-2 aria-[invalid]:ring-destructive/35",
    ],
    variants: {
        variant: {
            default: "bg-primary text-primary-foreground hover:bg-primary/90",
            destructive: "bg-destructive/90 text-white hover:bg-destructive",
            outline: "text-foreground/85 hover:bg-secondary/70 hover:text-foreground",
            secondary: "bg-secondary/80 text-secondary-foreground hover:bg-secondary",
            ghost: "text-muted-foreground hover:bg-secondary/60 hover:text-foreground",
            link: "text-primary underline-offset-4 hover:underline",
        },
        size: {
            default: "h-8.5 px-3.5 py-1.5",
            sm: "h-8 rounded-lg gap-1.5 px-2.5 text-[12px]",
            lg: "h-10 rounded-lg px-5 text-[13px]",
            icon: "size-8.5",
            "icon-sm": "size-7.5",
            "icon-lg": "size-9.5",
        },
    },
    defaultVariants: {
        variant: "default",
        size: "default",
    },
});
export const Button = (props) => {
    const [, rest] = splitProps(props, [
        "class",
        "variant",
        "size",
    ]);
    return (<ButtonPrimitive data-slot="button" class={buttonVariants({
            variant: props.variant,
            size: props.size,
            class: props.class,
        })} {...rest}/>);
};
