import { defineConfig } from "vite-plus";
import c7t from "@fierst/c7t/vite";
import { staticAdapter } from "@fierst/c7t/static";

export default defineConfig({
  plugins: [c7t({ adapter: staticAdapter({ fallback: "404.html" }) })],
});
