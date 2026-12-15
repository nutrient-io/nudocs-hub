import type { ComponentProps } from "react";
import { Focusable, Tooltip, TooltipTrigger } from "react-aria-components";
import styles from "./Tip.module.css";

/**
 * The app's one tooltip: built on React Aria, shown after a short hover or on keyboard focus.
 * Use it instead of a `title` attribute, whose native tooltip is slow and resets on scroll.
 */
export function Tip({
  text,
  placement = "top",
  children,
}: {
  text: string;
  placement?: "top" | "bottom" | "left" | "right";
  children: ComponentProps<typeof Focusable>["children"];
}) {
  return (
    <TooltipTrigger delay={300} closeDelay={0}>
      <Focusable>{children}</Focusable>
      <Tooltip placement={placement} offset={10} className={styles.tip}>
        {text}
      </Tooltip>
    </TooltipTrigger>
  );
}
