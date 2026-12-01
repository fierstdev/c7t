import type { RouteProps } from "@fierst/c7t";

export default function StreamLayout(props: RouteProps) {
  return <div class="stream-lab">{props.children}</div>;
}
