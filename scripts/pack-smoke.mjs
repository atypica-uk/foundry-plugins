import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const packagesDir = join(root, "packages");
const REQUIRED_FILES = [
  "package.json",
  "README.md",
  "LICENSE",
  "dist/index.js",
  "dist/index.d.ts",
];
const FORBIDDEN_PREFIXES = ["src/", "test/", "tsconfig"];
function sidecarCheck(label, factoryCall, input) {
  return `{
      const toolPlugin = ${factoryCall};
      const tool = toolPlugin.brokeredTools?.[0];
      if (typeof tool?.sidecar?.module !== "string") {
        throw new Error("${label} plugin has no sidecar descriptor");
      }
      const { copyFileSync, mkdtempSync, rmSync, statSync } = await import("node:fs");
      const { tmpdir } = await import("node:os");
      const { join } = await import("node:path");
      const { pathToFileURL } = await import("node:url");
      if (!statSync(tool.sidecar.module).isFile()) {
        throw new Error("${label} sidecar module is not a file");
      }
      const sidecarDir = mkdtempSync(join(tmpdir(), "foundry-sidecar-smoke-"));
      try {
        const copied = join(sidecarDir, "sidecar.mjs");
        copyFileSync(tool.sidecar.module, copied);
        const bundle = await import(pathToFileURL(copied).href);
        if (typeof bundle.run !== "function") {
          throw new Error("${label} sidecar bundle has no run export");
        }
        const result = await bundle.run(${JSON.stringify(input)}, {
          fetch: async () =>
            new Response('{"status":200,"data":{}}', {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          signal: new AbortController().signal,
          progress: () => {},
          options: tool.sidecar.options,
          credentials: { GITHUB_TOKEN: "ghp_smoke_token" },
          runID: "run-smoke",
          sessionID: "session-smoke",
          agentID: "agent-smoke",
          callID: "call-smoke",
        });
        if (result?.isError === true) {
          throw new Error("${label} sidecar run failed: " + result.content);
        }
      } finally {
        rmSync(sidecarDir, { recursive: true, force: true });
      }
    }`;
}
const SIDECAR_CHECKS = new Map([
  [
    "@atypica/foundry-plugin-http-get",
    sidecarCheck(
      "http-get",
      `plugin.httpGet({ hosts: ["example.com"] })`,
      { url: "https://example.com/" },
    ),
  ],
  [
    "@atypica/foundry-plugin-github",
    sidecarCheck(
      "github",
      `plugin.github({ token: "ghp_smoke_token" })`,
      { method: "GET", path: "/rate_limit" },
    ),
  ],
]);
const SIDECAR_BUNDLE_PACKAGES = new Set(SIDECAR_CHECKS.keys());

function run(command, args, cwd) {
  execFileSync(command, args, { cwd, stdio: "inherit", env: process.env });
}

function capture(command, args, cwd) {
  return execFileSync(command, args, {
    cwd,
    encoding: "utf8",
    env: process.env,
  }).trim();
}

const packageDirs = readdirSync(packagesDir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => join(packagesDir, entry.name))
  .filter((dir) => {
    try {
      return JSON.parse(readFileSync(join(dir, "package.json"), "utf8")).private !== true;
    } catch {
      return false;
    }
  });

if (packageDirs.length === 0) {
  throw new Error("pack-smoke found no publishable packages");
}

for (const dir of packageDirs) {
  const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const peerRange = pkg.peerDependencies?.["@atypica/foundry"];
  if (typeof peerRange !== "string") {
    throw new Error(`${pkg.name}: missing @atypica/foundry peer dependency`);
  }
  const typesNode = pkg.devDependencies?.["@types/node"];
  const typescript = pkg.devDependencies?.typescript;
  if (typeof typesNode !== "string" || typeof typescript !== "string") {
    throw new Error(`${pkg.name}: @types/node and typescript must be dev dependencies`);
  }

  const consumer = mkdtempSync(join(tmpdir(), `foundry-plugin-smoke-${basename(dir)}-`));
  try {
    run("npm", ["run", "build"], dir);

    const packed = JSON.parse(
      capture(
        "npm",
        ["pack", "--json", "--ignore-scripts", "--pack-destination", consumer],
        dir,
      ),
    );
    const tarball = packed[0]?.filename;
    if (tarball === undefined) {
      throw new Error(`${pkg.name}: npm pack produced no tarball`);
    }

    const shipped = new Set(packed[0].files.map((entry) => entry.path));
    const requiredFiles = SIDECAR_BUNDLE_PACKAGES.has(pkg.name)
      ? [...REQUIRED_FILES, "dist/sidecar.mjs"]
      : REQUIRED_FILES;
    for (const required of requiredFiles) {
      if (!shipped.has(required)) {
        throw new Error(`${pkg.name}: tarball is missing ${required}`);
      }
    }
    for (const path of shipped) {
      if (FORBIDDEN_PREFIXES.some((prefix) => path.startsWith(prefix))) {
        throw new Error(`${pkg.name}: tarball unexpectedly ships ${path}`);
      }
    }

    writeFileSync(
      join(consumer, "package.json"),
      `${JSON.stringify(
        {
          name: "foundry-plugin-pack-smoke",
          private: true,
          type: "module",
          dependencies: {
            [pkg.name]: `file:${join(consumer, tarball)}`,
            "@atypica/foundry": peerRange,
          },
          devDependencies: {
            "@types/node": typesNode,
            typescript,
          },
        },
        null,
        2,
      )}\n`,
    );
    writeFileSync(
      join(consumer, "index.ts"),
      `import * as plugin from "${pkg.name}";
import { definePlugin } from "@atypica/foundry";

const factories = Object.values(plugin).filter((value) => typeof value === "function");
export const factoryCount = factories.length;
void definePlugin;
`,
    );
    writeFileSync(
      join(consumer, "tsconfig.json"),
      `${JSON.stringify(
        {
          compilerOptions: {
            target: "ES2022",
            module: "NodeNext",
            moduleResolution: "NodeNext",
            strict: true,
            noEmit: true,
            skipLibCheck: false,
            types: ["node"],
          },
          include: ["index.ts"],
        },
        null,
        2,
      )}\n`,
    );

    run("npm", ["install", "--no-audit", "--no-fund", "--ignore-scripts"], consumer);
    run(join(consumer, "node_modules/.bin/tsc"), ["--noEmit"], consumer);
    run(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `const [foundry, plugin, manifest] = await Promise.all([
  import("@atypica/foundry"),
  import(${JSON.stringify(pkg.name)}),
  import(${JSON.stringify(`${pkg.name}/package.json`)}, { with: { type: "json" } }),
]);
if (typeof foundry.definePlugin !== "function") {
  throw new Error("definePlugin is not exported by @atypica/foundry");
}
const factories = Object.values(plugin).filter((value) => typeof value === "function");
if (factories.length === 0) {
  throw new Error("the package exports no plugin factory");
}
if (manifest.default.version !== ${JSON.stringify(pkg.version)}) {
  throw new Error(\`tarball version \${manifest.default.version} does not match ${JSON.stringify(pkg.version)}\`);
}
const sidecarCheck = ${JSON.stringify(SIDECAR_CHECKS.get(pkg.name) ?? "")};
if (sidecarCheck !== "") {
  await (new Function("plugin", \`return (async () => { \${sidecarCheck} })()\`))(plugin);
}`,
      ],
      consumer,
    );

    console.log(`${pkg.name}@${pkg.version}: packed, installed and imported`);
  } finally {
    rmSync(consumer, { recursive: true, force: true });
  }
}
