import { splitProps } from "solid-js";
import { Breadcrumbs as BreadcrumbsPrimitive } from "@kobalte/core/breadcrumbs";
import { cx } from "@/lib/cva";
export const Breadcrumbs = (props) => {
    return (<BreadcrumbsPrimitive data-slot="breadcrumbs" separator={<svg xmlns="http://www.w3.org/2000/svg" class="size-4" viewBox="0 0 24 24">
          <path fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2" d="m9 18l6-6l-6-6"/>
        </svg>} {...props}/>);
};
export const BreadcrumbList = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<ol data-slot="breadcrumb-list" class={cx("text-muted-foreground flex flex-wrap items-center gap-1.5 text-sm break-words sm:gap-2.5", props.class)} {...rest}/>);
};
export const BreadcrumbsItem = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<li data-slot="breadcrumb-item" class={cx("inline-flex items-center gap-1.5", props.class)} {...rest}/>);
};
export const BreadcrumbsLink = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<BreadcrumbsPrimitive.Link data-slot="breadcrumb-link" class={cx("hover:text-foreground data-[current]:text-foreground transition-colors data-[current]:font-normal", props.class)} {...rest}/>);
};
export const BreadcrumbsSeparator = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<BreadcrumbsPrimitive.Separator data-slot="breadcrumb-separator" class={cx("[&>svg]:size-3.5", props.class)} {...rest}/>);
};
export const BreadcrumbsEllipsis = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<span data-slot="breadcrumb-ellipsis" role="presentation" aria-hidden="true" class={cx("flex size-9 items-center justify-center", props.class)} {...rest}>
      <svg xmlns="http://www.w3.org/2000/svg" class="size-4" viewBox="0 0 24 24">
        <g fill="none" stroke="currentColor" stroke-linecap="round" stroke-linejoin="round" stroke-width="2">
          <circle cx="12" cy="12" r="1"/>
          <circle cx="19" cy="12" r="1"/>
          <circle cx="5" cy="12" r="1"/>
        </g>
      </svg>
      <span class="sr-only">More</span>
    </span>);
};
