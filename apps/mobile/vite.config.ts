import vue from "@vitejs/plugin-vue";
import { viteStaticCopy } from "vite-plugin-static-copy";
import { defineConfig } from "vitest/config";

export default defineConfig({
  plugins: [
    vue(),
    viteStaticCopy({
      targets: [
        {
          // Chokidar 4 watches directories, not glob patterns.
          src: "../../packages/ui/node_modules/vditor/dist",
          dest: "vendor/vditor",
          // Keep dist/: Vditor appends /dist/js/... to its CDN base URL.
          rename: { stripBase: 4 },
        },
      ],
    }),
  ],
  server: {
    // Reached from the phone through `adb reverse tcp:1421 tcp:1421`.
    host: "127.0.0.1",
    port: 1421,
    strictPort: true,
  },
  test: {
    environment: "jsdom",
  },
});
