import { useContext } from "@fierst/c7t";
import { AuthContext } from "../context/auth.ts";

export function TaskBadge(props: { remaining: number }) {
  const { user } = useContext(AuthContext);
  return (
    <span class="task-badge">
      {props.remaining} open · {user()?.role ?? "guest"}
    </span>
  );
}
