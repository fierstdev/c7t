import "../styles.css";
import type { RouteProps } from "@fierst/c7t";

export default function DashboardLayout(props: RouteProps) {
  return <div class="dash-shell">{props.children}</div>;
}
