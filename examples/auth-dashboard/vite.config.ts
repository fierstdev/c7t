import { defineConfig } from "vite-plus";
import c7t from "@fierst/c7t/vite";
import { nodeAdapter } from "@fierst/c7t/node";

export default defineConfig({
  plugins: [c7t({ adapter: nodeAdapter({ trustProxy: true }) })],
});
