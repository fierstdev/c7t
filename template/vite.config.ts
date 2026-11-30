import { defineConfig } from "vite-plus";
import c7t from "@fierst/c7t/vite";

export default defineConfig({
  plugins: [c7t()],
  lint: {
    ignorePatterns: ["node_modules/**", "dist/**", ".vercel/**"],
    rules: {
      "require-yield": "off",
    },
    options: {
      typeAware: true,
      typeCheck: true,
    },
  },
});
