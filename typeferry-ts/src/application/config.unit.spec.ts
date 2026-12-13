import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { afterEach, describe, expect, it } from "vitest";

import {
  DEFAULT_APPLICATION_CONFIG,
  DEFAULT_TYPECHECK_CACHE_DIR,
  defineConfig,
  loadApplicationConfig,
  resolveApplicationConfig,
} from "./config";

const temporaryRoots: string[] = [];

afterEach(async () => {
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
