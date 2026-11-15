import { mkdir, copyFile } from "node:fs/promises";
import { resolve } from "node:path";
import { build } from "esbuild";

const option = process.argv.slice(2).find(arg => arg.startsWith("--out="));
const output = resolve(option?.slice(6) || "dist");
await mkdir(output, { recursive: true });
await build({
  entryPoints: ["src/main.ts"],
  bundle: true,
  format: "cjs",
  platform: "browser",
  target: "es2022",
  external: ["obsidian", "node:fs/promises", "node:path"],
  outfile: resolve(output, "main.js"),
  legalComments: "inline",
});
for (const filename of ["manifest.json", "styles.css"]) await copyFile(filename, resolve(output, filename));
