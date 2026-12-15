import { chmod, mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";

import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_APPLICATION_CONFIG,
  DEFAULT_TYPECHECK_CACHE_DIR,
  defineConfig,
  loadApplicationConfig,
  resolveApplicationConfig,
} from "./config";

const temporaryRoots: string[] = [];
const readOnlyDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    readOnlyDirs
      .splice(0)
      .map((dir) => chmod(dir, 0o755).catch(() => undefined)),
  );
  await Promise.all(
    temporaryRoots
      .splice(0)
      .map((root) => rm(root, { force: true, recursive: true })),
  );
});

describe("application configuration", () => {
  it("uses conventional defaults without a configuration file", () => {
    expect(resolveApplicationConfig("/workspace/application")).toEqual({
      ...DEFAULT_APPLICATION_CONFIG,
      root: "/workspace/application",
    });
  });

  it("accepts typed high-level overrides", () => {
    const configured = defineConfig({
      development: {
        clientPort: 4100,
        serverPort: 4200,
        serverEnvironmentFile: ".env.local",
        proxyRoutes: [{ pathPrefix: "/api" }],
      },
      build: {
        target: "es2024",
        sourceMaps: false,
        server: {
          external: ["sharp", "@scope/runtime/subpath"],
        },
      },
      test: {
        teardownTimeout: 7_500,
        unit: { timeout: 12_000 },
        integration: { timeout: 45_000, hookTimeout: 25_000, ciHookTimeout: 120_000 },
        browser: {
          browser: "firefox",
          maxWorkers: 2,
          ciMaxWorkers: 1,
          ciExitOnComplete: false,
        },
      },
      client: {
        targetAliases: [
          {
            find: "@/client/platform",
            web: "client/platform.web.ts",
            ios: "client/platform.native.ts",
          },
        ],
      },
      typecheck: {
        projects: ["packages/worker/tsconfig.json"],
        maxOldSpaceSizeMb: 4096,
      },
    });

    expect(
      resolveApplicationConfig("/workspace/application", configured),
    ).toMatchObject({
      development: {
        clientPort: 4100,
        serverPort: 4200,
        serverEnvironmentFile: ".env.local",
        proxyRoutes: expect.arrayContaining([
          expect.objectContaining({ pathPrefix: "/__h" }),
          expect.objectContaining({ pathPrefix: "/api" }),
        ]),
      },
      build: {
        target: "es2024",
        sourceMaps: false,
        server: {
          external: ["sharp", "@scope/runtime/subpath"],
        },
      },
      client: {
        targetAliases: [
          {
            find: "@/client/platform",
            web: "client/platform.web.ts",
            ios: "client/platform.native.ts",
          },
        ],
      },
      test: {
        teardownTimeout: 7_500,
        unit: { timeout: 12_000 },
        integration: { timeout: 45_000, hookTimeout: 25_000, ciHookTimeout: 120_000 },
        browser: {
          browser: "firefox",
          maxWorkers: 2,
          ciMaxWorkers: 1,
          ciExitOnComplete: false,
        },
      },
      typecheck: {
        projects: ["packages/worker/tsconfig.json"],
        maxOldSpaceSizeMb: 4096,
        groups: {},
        incremental: true,
        cacheDir: DEFAULT_TYPECHECK_CACHE_DIR,
        engine: "tsc",
      },
    });
  });

  it("validates structured typecheck projects, groups, engine, cacheDir, and concurrency", () => {
    const configured = resolveApplicationConfig(
      "/workspace/application",
      defineConfig({
        typecheck: {
          projects: [
            "tsconfig.json",
            {
              path: "./packages/worker/tsconfig.json",
              name: "worker",
              groups: ["runtime", "all"],
              maxOldSpaceSizeMb: 2048,
              mode: "build",
              engine: "tsc",
              incremental: false,
            },
            {
              path: "tsconfig.tests.json",
              name: "tests",
              engine: "tsgo",
            },
          ],
          groups: {
            runtime: ["tsconfig.json", "worker"],
            all: ["tsconfig.json", "worker", "tests"],
          },
          defaultGroup: "runtime",
          concurrency: 3,
          incremental: true,
          cacheDir: ".cache/tsbuildinfo",
          engine: "tsc",
          maxOldSpaceSizeMb: 4096,
        },
      }),
    );

    expect(configured.typecheck).toEqual({
      projects: [
        "tsconfig.json",
        {
          path: "packages/worker/tsconfig.json",
          name: "worker",
          groups: ["runtime", "all"],
          maxOldSpaceSizeMb: 2048,
          mode: "build",
          engine: "tsc",
          incremental: false,
        },
        {
          path: "tsconfig.tests.json",
          name: "tests",
          engine: "tsgo",
        },
      ],
      groups: {
        runtime: ["tsconfig.json", "worker"],
        all: ["tsconfig.json", "worker", "tests"],
      },
      defaultGroup: "runtime",
      concurrency: 3,
      incremental: true,
      cacheDir: ".cache/tsbuildinfo",
      engine: "tsc",
      maxOldSpaceSizeMb: 4096,
    });
  });

  it.each([
    { typecheck: { cacheDir: "/tmp/abs-cache" } },
    { typecheck: { cacheDir: "../escape" } },
    { typecheck: { cacheDir: "." } },
    { typecheck: { cacheDir: "a\0b" } },
    { typecheck: { projects: ["/abs/tsconfig.json"] } },
    { typecheck: { projects: ["../tsconfig.json"] } },
    { typecheck: { projects: ["tsconfig.json", "./tsconfig.json"] } },
    {
      typecheck: {
        projects: [
          { path: "a/tsconfig.json", name: "dup" },
          { path: "b/tsconfig.json", name: "dup" },
        ],
      },
    },
    { typecheck: { defaultGroup: "missing" } },
    { typecheck: { concurrency: 0 } },
    { typecheck: { concurrency: 1.5 } },
    { typecheck: { engine: "swc" } },
    { typecheck: { projects: [{ path: "tsconfig.json", mode: "emit" }] } },
    { typecheck: { projects: [{ path: "tsconfig.json", name: "bad name" }] } },
    { typecheck: { groups: { "bad group": ["tsconfig.json"] } } },
    { typecheck: { extraKey: true } },
  ])("rejects invalid typecheck configuration: %j", (invalidConfig) => {
    expect(() =>
      resolveApplicationConfig("/workspace/application", invalidConfig),
    ).toThrow();
  });

  it("rejects unsupported configuration fields", () => {
    expect(() =>
      resolveApplicationConfig("/workspace/application", {
        vite: { server: { port: 4100 } },
      }),
    ).toThrow(/vite/u);
  });

  it.each([
    [[""], /too_small|external/u],
    [["sharp", "sharp"], /duplicate|external/u],
    [["./sharp"], /package specifier/u],
    [["/sharp"], /package specifier/u],
    [["sharp*"], /package specifier/u],
    [["@scope"], /package specifier/u],
  ])("rejects invalid server externals: %j", (external, expected) => {
    expect(() =>
      resolveApplicationConfig("/workspace/application", {
        build: { server: { external } },
      }),
    ).toThrow(expected);
  });

  it("accepts externals declared as direct production dependencies", async () => {
    const root = await writeApplication({
      dependencies: { sharp: "1.0.0", "@scope/runtime": "1.0.0" },
      devDependencies: {},
    });

    await writeFile(
      path.join(root, "typeferry.config.ts"),
      "export default { build: { server: { external: ['sharp', '@scope/runtime/subpath'] } } }\n",
    );

    await expect(loadApplicationConfig(root)).resolves.toMatchObject({
      build: {
        server: { external: ["sharp", "@scope/runtime/subpath"] },
      },
    });
  });

  it.each([
    [
      { dependencies: {}, devDependencies: { sharp: "1.0.0" } },
      /devDependencies/u,
    ],
    [{ dependencies: {}, devDependencies: {} }, /dependencies/u],
  ])(
    "rejects externals outside direct production dependencies",
    async (manifest, expected) => {
      const root = await writeApplication(manifest);

      await writeFile(
        path.join(root, "typeferry.config.ts"),
        "export default { build: { server: { external: ['sharp'] } } }\n",
      );

      await expect(loadApplicationConfig(root)).rejects.toThrow(expected);
    },
  );

  it("rejects unsafe development proxy prefixes", () => {
    expect(() =>
      resolveApplicationConfig("/workspace/application", {
        development: { proxyRoutes: [{ pathPrefix: "/" }] },
      }),
    ).toThrow(/pathPrefix/u);

    expect(() =>
      resolveApplicationConfig("/workspace/application", {
        development: { proxyRoutes: [{ pathPrefix: "/api?admin=true" }] },
      }),
    ).toThrow(/pathPrefix/u);
  });

  it("preserves application tooling extension callbacks", () => {
    const afterBuild = async (): Promise<void> => undefined;
    const vite = (config: unknown): unknown => config;
    const resolved = resolveApplicationConfig("/workspace/application", {
      extensions: { afterBuild, vite },
    });

    expect(resolved.extensions.afterBuild).toBeTypeOf("function");
    expect(resolved.extensions.vite?.({}, { command: "build", target: "web" })).toEqual({});
  });

  it("loads application configuration with the root alias", async () => {
    const root = await writeApplication({
      dependencies: {},
      devDependencies: {},
    });
    await mkdir(path.join(root, "common"));
    await writeFile(
      path.join(root, "common", "ports.ts"),
      "export const CLIENT_PORT = 4100\n",
    );
    await writeFile(
      path.join(root, "typeferry.config.ts"),
      "import { CLIENT_PORT } from '@/common/ports'\nexport default { development: { clientPort: CLIENT_PORT } }\n",
    );

    await expect(loadApplicationConfig(root)).resolves.toMatchObject({
      development: { clientPort: 4100 },
    });

    const entries = await readdir(root);
    expect(entries.filter((name) => name.startsWith(".typeferry-config-"))).toEqual([]);
  });

  it("cleans up temporary compiled config files even when config loading fails", async () => {
    const root = await writeApplication({
      dependencies: {},
      devDependencies: {},
    });
    await writeFile(
      path.join(root, "typeferry.config.ts"),
      "export default { unknownKey: true }\n",
    );

    await expect(loadApplicationConfig(root)).rejects.toThrow();
    const entries = await readdir(root);
    expect(entries.filter((name) => name.startsWith(".typeferry-config-"))).toEqual([]);
  });

  it("loads configuration from a read-only application root without writing temporary files", async () => {
    const root = await writeApplication({
      dependencies: {},
      devDependencies: {},
    });
    await mkdir(path.join(root, "common"));
    await writeFile(
      path.join(root, "common", "ports.ts"),
      "export const CLIENT_PORT = 4123\n",
    );
    await writeFile(
      path.join(root, "typeferry.config.ts"),
      [
        'import path from "node:path";',
        'import { CLIENT_PORT } from "@/common/ports";',
        "export default {",
        "  development: {",
        "    clientPort: CLIENT_PORT,",
        '    serverEnvironmentFile: path.join("config", ".env.ro"),',
        "  },",
        "};",
      ].join("\n"),
    );

    readOnlyDirs.push(root);
    await chmod(root, 0o555);

    await expect(loadApplicationConfig(root)).resolves.toMatchObject({
      development: {
        clientPort: 4123,
        serverEnvironmentFile: path.join("config", ".env.ro"),
      },
    });

    const entries = await readdir(root);
    expect(entries.filter((name) => name.startsWith(".typeferry-config-"))).toEqual([]);
  });

  it("resolves hoisted monorepo ESM and CJS packages when the application root is read-only", async () => {
    const workspaceRoot = await mkdtemp(
      path.join(os.tmpdir(), "typeferry-config-monorepo-"),
    );
    temporaryRoots.push(workspaceRoot);

    const esmPkgDir = path.join(workspaceRoot, "node_modules", "hoisted-esm-pkg");
    const cjsPkgDir = path.join(workspaceRoot, "node_modules", "hoisted-cjs-pkg");
    const appRoot = path.join(workspaceRoot, "apps", "web");

    await mkdir(esmPkgDir, { recursive: true });
    await mkdir(cjsPkgDir, { recursive: true });
    await mkdir(appRoot, { recursive: true });

    await writeFile(
      path.join(esmPkgDir, "package.json"),
      JSON.stringify({
        name: "hoisted-esm-pkg",
        type: "module",
        exports: { ".": "./index.js" },
      }),
    );
    await writeFile(
      path.join(esmPkgDir, "index.js"),
      "export const CLIENT_PORT = 4321;\n",
    );

    await writeFile(
      path.join(cjsPkgDir, "package.json"),
      JSON.stringify({
        name: "hoisted-cjs-pkg",
        main: "./index.cjs",
      }),
    );
    await writeFile(
      path.join(cjsPkgDir, "index.cjs"),
      "module.exports = { SERVER_PORT: 4322 };\n",
    );

    await writeFile(
      path.join(appRoot, "package.json"),
      JSON.stringify({ name: "web", dependencies: {}, devDependencies: {} }),
    );
    await writeFile(
      path.join(appRoot, "typeferry.config.ts"),
      [
        'import { CLIENT_PORT } from "hoisted-esm-pkg";',
        'import cjsPkg from "hoisted-cjs-pkg";',
        "export default {",
        "  development: {",
        "    clientPort: CLIENT_PORT,",
        "    serverPort: cjsPkg.SERVER_PORT,",
        "  },",
        "};",
      ].join("\n"),
    );

    readOnlyDirs.push(appRoot);
    await chmod(appRoot, 0o555);

    await expect(loadApplicationConfig(appRoot)).resolves.toMatchObject({
      development: {
        clientPort: 4321,
        serverPort: 4322,
      },
    });
  });

  it("preserves source import.meta metadata and createRequire resolution across bundled modules", async () => {
    const root = await writeApplication({
      dependencies: {},
      devDependencies: {},
    });
    const helperDir = path.join(root, "common");
    const helperPath = path.join(helperDir, "meta-helper.ts");
    const configPath = path.join(root, "typeferry.config.ts");

    await mkdir(helperDir);
    await writeFile(
      helperPath,
      [
        "export const helperMeta = {",
        "  url: import.meta.url,",
        "  dirname: import.meta.dirname,",
        "  filename: import.meta.filename,",
        "};",
      ].join("\n"),
    );
    await writeFile(
      configPath,
      [
        "// leading comment",
        'import { createRequire } from "node:module";',
        'import path from "node:path";',
        'import { fileURLToPath } from "node:url";',
        'import { helperMeta } from "@/common/meta-helper";',
        "const __dirname = path.dirname(fileURLToPath(import.meta.url));",
        "const require = createRequire(import.meta.url);",
        "const resolvedManifest = require.resolve(\"./package.json\");",
        "export default {",
        "  extensions: {",
        "    vite: (viteConfig: Record<string, unknown>) => ({",
        "      ...viteConfig,",
        "      define: {",
        "        configUrl: JSON.stringify(import.meta.url),",
        "        configDirname: JSON.stringify(import.meta.dirname),",
        "        configFilename: JSON.stringify(import.meta.filename),",
        "        computedDirname: JSON.stringify(__dirname),",
        "        helperMeta: JSON.stringify(helperMeta),",
        "        resolvedManifest: JSON.stringify(resolvedManifest),",
        "      },",
        "    }),",
        "  },",
        "};",
      ].join("\n"),
    );

    const resolved = await loadApplicationConfig(root);
    const canonicalRoot = await realpath(root);
    const canonicalHelperDir = path.join(canonicalRoot, "common");
    const canonicalHelperPath = path.join(canonicalHelperDir, "meta-helper.ts");
    const canonicalConfigPath = path.join(canonicalRoot, "typeferry.config.ts");
    const viteResult = resolved.extensions.vite?.(
      {},
      { command: "build", target: "web" },
    );
    const define = viteResult?.define as Record<string, string>;

    expect(JSON.parse(define["configUrl"] ?? "")).toBe(
      pathToFileURL(canonicalConfigPath).href,
    );
    expect(JSON.parse(define["configDirname"] ?? "")).toBe(canonicalRoot);
    expect(JSON.parse(define["configFilename"] ?? "")).toBe(canonicalConfigPath);
    expect(JSON.parse(define["computedDirname"] ?? "")).toBe(canonicalRoot);
    expect(JSON.parse(define["helperMeta"] ?? "")).toEqual({
      url: pathToFileURL(canonicalHelperPath).href,
      dirname: canonicalHelperDir,
      filename: canonicalHelperPath,
    });
    expect(JSON.parse(define["resolvedManifest"] ?? "")).toBe(
      path.join(canonicalRoot, "package.json"),
    );
  });

  it("re-evaluates configuration without stale ESM cache across repeated calls", async () => {
    const root = await writeApplication({
      dependencies: {},
      devDependencies: {},
    });
    await writeFile(
      path.join(root, "typeferry.config.ts"),
      [
        "export default {",
        "  development: {",
        '    clientPort: Number(process.env["TEST_TYPEFERRY_CONFIG_PORT"] ?? "8000"),',
        "  },",
        "};",
      ].join("\n"),
    );

    const previousPort = process.env["TEST_TYPEFERRY_CONFIG_PORT"];

    try {
      process.env["TEST_TYPEFERRY_CONFIG_PORT"] = "4501";
      await expect(loadApplicationConfig(root)).resolves.toMatchObject({
        development: { clientPort: 4501 },
      });

      process.env["TEST_TYPEFERRY_CONFIG_PORT"] = "4502";
      await expect(loadApplicationConfig(root)).resolves.toMatchObject({
        development: { clientPort: 4502 },
      });
    } finally {
      if (previousPort === undefined) {
        delete process.env["TEST_TYPEFERRY_CONFIG_PORT"];
      } else {
        process.env["TEST_TYPEFERRY_CONFIG_PORT"] = previousPort;
      }
    }
  });

  it("bundles local JSON imports and tsconfig paths TypeScript aliases inline", async () => {
    const root = await writeApplication({
      dependencies: {},
      devDependencies: {},
    });
    await mkdir(path.join(root, "common"));
    await mkdir(path.join(root, "lib"));
    await writeFile(
      path.join(root, "tsconfig.json"),
      JSON.stringify({
        compilerOptions: {
          baseUrl: ".",
          paths: {
            "custom-lib/*": ["./lib/*"],
          },
        },
      }),
    );
    await writeFile(
      path.join(root, "common", "settings.json"),
      JSON.stringify({ clientPort: 4601 }),
    );
    await writeFile(
      path.join(root, "lib", "custom-port.ts"),
      "export const SERVER_PORT: number = 4602;\n",
    );
    await writeFile(
      path.join(root, "typeferry.config.ts"),
      [
        'import settings from "./common/settings.json";',
        'import { SERVER_PORT } from "custom-lib/custom-port";',
        "export default {",
        "  development: {",
        "    clientPort: settings.clientPort,",
        "    serverPort: SERVER_PORT,",
        "  },",
        "};",
      ].join("\n"),
    );

    await expect(loadApplicationConfig(root)).resolves.toMatchObject({
      development: {
        clientPort: 4601,
        serverPort: 4602,
      },
    });
  });

  it("loads configuration when passed a relative root path", async () => {
    const root = await writeApplication({
      dependencies: {},
      devDependencies: {},
    });
    await mkdir(path.join(root, "common"));
    await writeFile(
      path.join(root, "common", "ports.ts"),
      "export const CLIENT_PORT = 4701;\n",
    );
    await writeFile(
      path.join(root, "typeferry.config.ts"),
      [
        'import { CLIENT_PORT } from "@/common/ports";',
        "export default {",
        "  development: {",
        "    clientPort: CLIENT_PORT,",
        "  },",
        "  extensions: {",
        "    vite: (viteConfig: Record<string, unknown>) => ({",
        "      ...viteConfig,",
        "      define: {",
        "        configDirname: JSON.stringify(import.meta.dirname),",
        "      },",
        "    }),",
        "  },",
        "};",
      ].join("\n"),
    );

    const relativeRoot = path.relative(process.cwd(), root);
    const resolved = await loadApplicationConfig(relativeRoot);
    const canonicalRoot = await realpath(root);
    const viteResult = resolved.extensions.vite?.(
      {},
      { command: "build", target: "web" },
    );
    const define = viteResult?.define as Record<string, string>;

    expect(resolved.root).toBe(path.resolve(root));
    expect(resolved.development.clientPort).toBe(4701);
    expect(JSON.parse(define["configDirname"] ?? "")).toBe(canonicalRoot);
  });

  it("supports named CJS imports and dynamic ESM imports from hoisted packages on read-only roots", async () => {
    const workspaceRoot = await mkdtemp(
      path.join(os.tmpdir(), "typeferry-config-dynamic-"),
    );
    temporaryRoots.push(workspaceRoot);

    const esmPkgDir = path.join(workspaceRoot, "node_modules", "hoisted-esm-pkg");
    const cjsPkgDir = path.join(workspaceRoot, "node_modules", "hoisted-cjs-pkg");
    const appRoot = path.join(workspaceRoot, "apps", "web");

    await mkdir(esmPkgDir, { recursive: true });
    await mkdir(cjsPkgDir, { recursive: true });
    await mkdir(appRoot, { recursive: true });

    await writeFile(
      path.join(esmPkgDir, "package.json"),
      JSON.stringify({
        name: "hoisted-esm-pkg",
        type: "module",
        exports: { ".": "./index.js" },
      }),
    );
    await writeFile(
      path.join(esmPkgDir, "index.js"),
      "export const CLIENT_PORT = 4801;\n",
    );

    await writeFile(
      path.join(cjsPkgDir, "package.json"),
      JSON.stringify({
        name: "hoisted-cjs-pkg",
        main: "./index.cjs",
      }),
    );
    await writeFile(
      path.join(cjsPkgDir, "index.cjs"),
      "exports.SERVER_PORT = 4802;\n",
    );

    await writeFile(
      path.join(appRoot, "package.json"),
      JSON.stringify({ name: "web", dependencies: {}, devDependencies: {} }),
    );
    await writeFile(
      path.join(appRoot, "typeferry.config.ts"),
      [
        'import { SERVER_PORT } from "hoisted-cjs-pkg";',
        'const dynamicEsm = await import("hoisted-esm-pkg");',
        "export default {",
        "  development: {",
        "    clientPort: dynamicEsm.CLIENT_PORT,",
        "    serverPort: SERVER_PORT,",
        "  },",
        "};",
      ].join("\n"),
    );

    readOnlyDirs.push(appRoot);
    await chmod(appRoot, 0o555);

    await expect(loadApplicationConfig(appRoot)).resolves.toMatchObject({
      development: {
        clientPort: 4801,
        serverPort: 4802,
      },
    });
  });

  it("handles UTF-8 BOM and shebang lines while preserving import.meta metadata", async () => {
    const root = await writeApplication({
      dependencies: {},
      devDependencies: {},
    });
    const configPath = path.join(root, "typeferry.config.ts");

    await writeFile(
      configPath,
      [
        "\uFEFF#!/usr/bin/env node",
        "export default {",
        "  extensions: {",
        "    vite: (viteConfig: Record<string, unknown>) => ({",
        "      ...viteConfig,",
        "      define: {",
        "        configFilename: JSON.stringify(import.meta.filename),",
        "      },",
        "    }),",
        "  },",
        "};",
      ].join("\n"),
    );

    const resolved = await loadApplicationConfig(root);
    const canonicalConfigPath = await realpath(configPath);
    const viteResult = resolved.extensions.vite?.(
      {},
      { command: "build", target: "web" },
    );
    const define = viteResult?.define as Record<string, string>;

    expect(JSON.parse(define["configFilename"] ?? "")).toBe(canonicalConfigPath);
  });

  it("rejects cleanly when a configuration file imports a missing external package", async () => {
    const root = await writeApplication({
      dependencies: {},
      devDependencies: {},
    });
    await writeFile(
      path.join(root, "typeferry.config.ts"),
      'import missing from "nonexistent-typeferry-test-pkg-xyz";\nexport default { development: { clientPort: missing } };\n',
    );

    await expect(loadApplicationConfig(root)).rejects.toThrow(
      /nonexistent-typeferry-test-pkg-xyz/u,
    );
  });

  it("resolves default and custom declarative hooks configuration", () => {
    expect(resolveApplicationConfig("/workspace/application").hooks).toEqual({
      runner: [],
      preCommit: {
        enabled: true,
        format: true,
        lint: true,
        typecheck: true,
        formatExtensions: [],
        lintExtensions: [],
        commands: [],
      },
      postCommit: [],
      prePush: [],
    });

    const disabledPreCommit = resolveApplicationConfig(
      "/workspace/application",
      defineConfig({ hooks: { preCommit: false } }),
    );
    expect(disabledPreCommit.hooks.preCommit).toEqual({
      enabled: false,
      format: false,
      lint: false,
      typecheck: false,
      formatExtensions: [],
      lintExtensions: [],
      commands: [],
    });

    const configured = resolveApplicationConfig(
      "/workspace/application",
      defineConfig({
        hooks: {
          runner: ["just", "app"],
          preCommit: {
            format: false,
            lint: true,
            typecheck: ["npm", "run", "check"],
            formatExtensions: [".YAML"],
            lintExtensions: [".MTS"],
            commands: ["echo ok"],
          },
          postCommit: ["git rev-parse HEAD > commit"],
          prePush: [["./scripts/audit.sh"]],
        },
      }),
    );

    expect(configured.hooks).toEqual({
      runner: ["just", "app"],
      preCommit: {
        enabled: true,
        format: false,
        lint: true,
        typecheck: ["npm", "run", "check"],
        formatExtensions: [".yaml"],
        lintExtensions: [".mts"],
        commands: ["echo ok"],
      },
      postCommit: ["git rev-parse HEAD > commit"],
      prePush: [["./scripts/audit.sh"]],
    });
    const preCommitObjectTypecheck = resolveApplicationConfig(
      "/workspace/application",
      defineConfig({
        hooks: {
          preCommit: {
            typecheck: { mode: "staged", group: "runtime" },
          },
        },
      }),
    );
    expect(preCommitObjectTypecheck.hooks.preCommit.typecheck).toEqual({
      mode: "staged",
      group: "runtime",
    });

    const preCommitDefaultModeTypecheck = resolveApplicationConfig(
      "/workspace/application",
      defineConfig({
        hooks: {
          preCommit: {
            typecheck: {},
          },
        },
      }),
    );
    expect(preCommitDefaultModeTypecheck.hooks.preCommit.typecheck).toEqual({
      mode: "full",
    });
  });

  it.each([
    { hooks: { runner: [] } },
    { hooks: { postCommit: [""] } },
    { hooks: { prePush: [["echo", "a\0b"]] } },
    { hooks: { preCommit: { formatExtensions: ["yaml"] } } },
    { hooks: { preCommit: { typecheck: { mode: "incremental" } } } },
    { hooks: { preCommit: { typecheck: { group: "bad group" } } } },
    { hooks: { preCommit: { typecheck: { extra: true } } } },
    { hooks: { extraKey: true } },
    { hooks: { preCommit: { extraKey: true } } },
    { development: { host: "bad\nhost" } },
    { development: { allowedHosts: ["*"] } },
    { development: { allowedHosts: ["0.0.0.0"] } },
    { development: { allowedHosts: ["bad host"] } },
  ])("rejects invalid hooks configuration: %j", (invalidConfig) => {
    expect(() =>
      resolveApplicationConfig("/workspace/application", invalidConfig),
    ).toThrow();
  });
});

async function writeApplication(manifest: {
  readonly dependencies: Readonly<Record<string, string>>;
  readonly devDependencies: Readonly<Record<string, string>>;
}): Promise<string> {
  const root = await mkdtemp(path.join(os.tmpdir(), "typeferry-config-"));
  temporaryRoots.push(root);
  await writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ name: "fixture", ...manifest }),
  );
  return root;
}
