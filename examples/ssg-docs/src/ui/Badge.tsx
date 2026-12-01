import type { View } from "@fierst/c7t";

export function Badge(props: { children?: View; variant?: "default" | "outline" }) {
  return (
    <span class="ui-badge" data-variant={props.variant ?? "default"}>
      {props.children}
    </span>
  );
}
