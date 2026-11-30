import { createContext, signal, type Signal } from "@fierst/c7t";

export interface User {
  id: string;
  name: string;
  role: "admin" | "member";
}

export const AuthContext = createContext<{
  user: Signal<User | null>;
  logout: () => Promise<void>;
}>({
  user: signal<User | null>(null),
  logout: async () => {},
});
