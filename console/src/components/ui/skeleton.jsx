import { mergeProps, splitProps } from "solid-js";
import { Root as SkeletonPrimitive } from "@kobalte/core/skeleton";
import { cx } from "@/lib/cva";
export const Skeleton = (props) => {
    const merge = mergeProps({
        radius: 8,
    }, props);
    const [, rest] = splitProps(merge, ["class"]);
    return (<SkeletonPrimitive data-slot="skeleton" class={cx("relative translate-z-0", "data-[visible=true]:after:bg-accent data-[visible=true]:after:absolute data-[visible=true]:after:inset-0 data-[visible=true]:after:z-[11] data-[visible=true]:after:content-['']", "data-[visible=true]:animate-pulse data-[visible=true]:overflow-hidden", props.class)} {...rest}/>);
};
