import { build } from "esbuild";

await build({
  entryPoints: [
    "extension-src/content.ts",
    "extension-src/energy-worklet.ts",
  ],
  outdir: "dist",
  bundle: true,
  format: "iife",
  target: ["chrome120"],
  sourcemap: false,
  minify: false,
});

console.log("Built dist/content.js and dist/energy-worklet.js");
