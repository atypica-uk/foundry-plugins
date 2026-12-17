import { build } from "esbuild";
import { fileURLToPath } from "node:url";

await build({
  entryPoints: [fileURLToPath(new URL("../src/sidecar.ts", import.meta.url))],
  outfile: fileURLToPath(new URL("../dist/sidecar.mjs", import.meta.url)),
  bundle: true,
  format: "esm",
  platform: "node",
  target: "es2022",
  legalComments: "none",
  logLevel: "warning",
});
