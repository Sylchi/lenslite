import { splitProps } from "solid-js";
import { Badge as BadgePrimitive } from "@kobalte/core/badge";
import { cva } from "@/lib/cva";
export const badgeVariants = cva({
    base: "inline-flex items-center justify-center rounded-md px-1.5 py-0.5 text-[10px] font-medium w-fit whitespace-nowrap shrink-0 [&>svg]:size-3 gap-1 [&>svg]:pointer-events-none focus-visible:ring-2 focus-visible:ring-ring/50 aria-invalid:ring-destructive/20 dark:aria-invalid:ring-destructive/40 transition-colors overflow-hidden",
    variants: {
        variant: {
            default: "bg-primary/15 text-primary [a&]:hover:bg-primary/20",
            secondary: "bg-secondary/80 text-secondary-foreground [a&]:hover:bg-secondary",
            destructive: "bg-destructive/90 text-white [a&]:hover:bg-destructive focus-visible:ring-destructive/20 dark:focus-visible:ring-destructive/40 dark:bg-destructive/60",
            outline: "bg-secondary/45 text-muted-foreground [a&]:hover:bg-secondary [a&]:hover:text-foreground",
        },
    },
    defaultVariants: {
        variant: "default",
    },
});
export const Badge = (props) => {
    const [, rest] = splitProps(props, ["class", "variant"]);
    return (<BadgePrimitive data-slot="badge" class={badgeVariants({
            variant: props.variant,
            class: props.class,
        })} {...rest}/>);
};
