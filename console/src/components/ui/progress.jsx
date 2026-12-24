import { splitProps } from "solid-js";
import { Progress as ProgressPrimitive } from "@kobalte/core/progress";
import { cx } from "@/lib/cva";
export const Progress = (props) => {
    const [, rest] = splitProps(props, ["class", "children"]);
    return (<ProgressPrimitive data-slot="progress" class={cx("flex w-full flex-col gap-3", props.class)} {...rest}>
      {props.children}
      <ProgressPrimitive.Track data-slot="progress-track" class="bg-primary/20 relative h-2 w-full overflow-hidden rounded-full">
        <ProgressPrimitive.Fill data-slot="progress-fill" class="bg-primary h-full w-(--kb-progress-fill-width) transition-all"/>
      </ProgressPrimitive.Track>
    </ProgressPrimitive>);
};
export const ProgressGroup = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<div data-slot="progress-group" class={cx("flex justify-between", props.class)} {...rest}/>);
};
export const ProgressLabel = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<ProgressPrimitive.Label data-slot="progress-label" class={cx("text-sm font-medium select-none", props.class)} {...rest}/>);
};
export const ProgressValueLabel = (props) => {
    const [, rest] = splitProps(props, ["class"]);
    return (<ProgressPrimitive.ValueLabel data-slot="progress-value-label" class={cx("text-sm font-medium select-none", props.class)} {...rest}/>);
};
