import { defineConfig } from "tsup";

export default defineConfig({
  entry: ["src/index.ts"],
  format: ["esm"],
  target: "node20",
  platform: "node",
  sourcemap: true,
  clean: true,
  // Workspace packages are bundled; third-party deps stay external (installed in the image).
  noExternal: [/^@aegis\//],
});
