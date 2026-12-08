import { build } from "esbuild";

await build({
  entryPoints: [
    "extension/src/content.ts",
    "extension/src/energy-worklet.ts",
  ],
  outdir: "extension/dist",
  bundle: true,
  format: "iife",
  target: ["chrome120"],
  sourcemap: false,
  minify: false,
});

console.log("Built extension/dist/content.js and extension/dist/energy-worklet.js");
