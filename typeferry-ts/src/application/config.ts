import { randomUUID } from "node:crypto";
import { access, readFile } from "node:fs/promises";
import { isBuiltin } from "node:module";
import path from "node:path";
import { pathToFileURL } from "node:url";

import {
  build as buildConfig,
  type BuildOptions,
  type Loader,
  type Plugin as EsbuildPlugin,
} from "esbuild";
import type { InlineConfig } from "vite";
import type {
  TestProjectConfiguration,
  ViteUserConfig as VitestConfig,
} from "vitest/config";
import { z } from "zod";

export type BrowserName = "chromium" | "firefox" | "webkit";
export type ApplicationTestConfig = VitestConfig;
export type ApplicationTestProjectConfiguration = TestProjectConfiguration;

export interface DevelopmentProxyRoute {
  readonly pathPrefix: string;
  /**
   * Exact hostname allowlist; omitted routes match every development host.
   */
  readonly hostnames?: readonly string[] | undefined;
  readonly preserveHostHeader?: boolean | undefined;
  readonly rewriteLocalhostCookies?: boolean | undefined;
}

export interface ResolvedDevelopmentProxyRoute {
  readonly pathPrefix: string;
  /**
   * Exact hostname allowlist; omitted routes match every development host.
   */
  readonly hostnames?: readonly string[] | undefined;
  readonly preserveHostHeader: boolean;
  readonly rewriteLocalhostCookies: boolean;
}

export type ApplicationTarget = 'web' | 'ios';
export type ManagedHookName = 'pre-commit' | 'post-commit' | 'pre-push';
export type HookCommand = string | readonly string[];

export type PreCommitTypecheckMode = 'full' | 'staged';

export interface PreCommitTypecheckConfig {
  readonly mode?: PreCommitTypecheckMode | undefined;
  readonly group?: string | undefined;
}

export interface ResolvedPreCommitTypecheckConfig {
  readonly mode: PreCommitTypecheckMode;
  readonly group?: string;
}

export type PreCommitTypecheckSetting =
  | boolean
  | HookCommand
  | PreCommitTypecheckConfig;

export type ResolvedPreCommitTypecheckSetting =
  | boolean
  | HookCommand
  | ResolvedPreCommitTypecheckConfig;

export interface PreCommitHookConfig {
  readonly format?: boolean | undefined;
  readonly lint?: boolean | undefined;
  readonly typecheck?: PreCommitTypecheckSetting | undefined;
  readonly formatExtensions?: readonly string[] | undefined;
  readonly lintExtensions?: readonly string[] | undefined;
  readonly commands?: readonly HookCommand[] | undefined;
}

export interface HooksConfig {
  readonly runner?: readonly string[] | undefined;
  readonly preCommit?: boolean | PreCommitHookConfig | undefined;
  readonly postCommit?: readonly HookCommand[] | undefined;
  readonly prePush?: readonly HookCommand[] | undefined;
}

export interface ResolvedPreCommitHookConfig {
  readonly enabled: boolean;
  readonly format: boolean;
  readonly lint: boolean;
  readonly typecheck: ResolvedPreCommitTypecheckSetting;
  readonly formatExtensions: readonly string[];
  readonly lintExtensions: readonly string[];
  readonly commands: readonly HookCommand[];
}

export interface ResolvedHooksConfig {
  readonly runner: readonly string[];
  readonly preCommit: ResolvedPreCommitHookConfig;
  readonly postCommit: readonly HookCommand[];
  readonly prePush: readonly HookCommand[];
}

/**
 * Optional Xcode build selection. Paths resolve from the application root;
 * select either a project or a workspace, never both.
 */
export interface IosXcodeConfig {
  readonly project?: string | undefined;
  readonly workspace?: string | undefined;
  readonly scheme?: string | undefined;
  readonly configuration?: string | undefined;
  readonly derivedDataPath?: string | undefined;
}

/**
 * Default simulator selection, overridden by the CLI's explicit device.
 */
export interface IosSimulatorConfig {
  readonly device?: string | undefined;
}

/**
 * Expected entitlements verified against an exported iOS archive or IPA.
 */
export interface IosReleaseEntitlementExpectations {
  readonly getTaskAllow?: boolean | undefined;
  readonly betaReportsActive?: boolean | undefined;
  readonly associatedDomains?: readonly string[] | undefined;
}

/**
 * Optional generic iOS release configuration. Signing credentials stay outside
 * configuration and are passed through Xcode accounts or explicit CLI flags.
 */
export interface IosReleaseConfig {
  readonly outputDir?: string | undefined;
  readonly sourcePackagesDir?: string | undefined;
  readonly configuration?: string | undefined;
  readonly exportOptionsPlist?: string | undefined;
  readonly uploadOptionsPlist?: string | undefined;
  readonly teamId?: string | undefined;
  readonly nonExemptEncryption?: boolean | undefined;
  readonly entitlements?: IosReleaseEntitlementExpectations | undefined;
}

export interface IosApplicationTarget {
  readonly runtime: 'capacitor';
  readonly xcode?: IosXcodeConfig | undefined;
  readonly simulator?: IosSimulatorConfig | undefined;
  readonly release?: IosReleaseConfig | undefined;
  readonly backend: { readonly origin: string };
  readonly permissions?: {
    readonly camera?: { readonly purpose: string } | undefined;
    readonly microphone?: { readonly purpose: string } | undefined;
  } | undefined;
}

export interface ClientTargetAlias {
  readonly find: string | RegExp;
  readonly web: string;
  readonly ios: string;
}

export const DEFAULT_TYPECHECK_CACHE_DIR = 'node_modules/.cache/typeferry/typecheck';
export type TypecheckEngine = 'tsc' | 'tsgo';
export type TypecheckProjectMode = 'noEmit' | 'build';

export interface TypecheckProjectConfig {
  readonly path: string;
  readonly name?: string | undefined;
  readonly groups?: readonly string[] | undefined;
  readonly maxOldSpaceSizeMb?: number | undefined;
  readonly mode?: TypecheckProjectMode | undefined;
  readonly engine?: TypecheckEngine | undefined;
  readonly incremental?: boolean | undefined;
}

export type TypecheckProjectEntry = string | TypecheckProjectConfig;

export interface TypecheckConfig {
  readonly projects?: readonly TypecheckProjectEntry[] | undefined;
  readonly groups?: Readonly<Record<string, readonly string[]>> | undefined;
  readonly defaultGroup?: string | undefined;
  readonly concurrency?: number | undefined;
  readonly incremental?: boolean | undefined;
  readonly cacheDir?: string | undefined;
  readonly engine?: TypecheckEngine | undefined;
  readonly maxOldSpaceSizeMb?: number | undefined;
}

export interface ApplicationIdentity {
  readonly id: string;
  readonly name: string;
}

export interface ApplicationToolingExtensions {
  readonly vite?: ((
    config: InlineConfig,
    context: { readonly command: "develop" | "build"; readonly target: ApplicationTarget },
  ) => InlineConfig) | undefined;
  readonly serverBuild?: ((options: BuildOptions) => BuildOptions) | undefined;
  readonly test?: ((config: VitestConfig) => VitestConfig) | undefined;
  readonly afterBuild?: ((context: { readonly target: ApplicationTarget }) => void | Promise<void>) | undefined;
}

export interface MigrationsConfig {
  readonly dir?: string | undefined;
  readonly importPath?: string | undefined;
  readonly symbol?: string | undefined;
}

export interface PwaBuildConfig {
  readonly enabled?: boolean | undefined;
  readonly entry?: string | undefined;
  readonly outfile?: string | undefined;
  readonly targets?: readonly ApplicationTarget[] | undefined;
  readonly revisionDefine?: string | undefined;
  readonly warmUrlsDefine?: string | undefined;
  readonly warmUrls?: {
    readonly extra?: readonly string[] | undefined;
    readonly rootAssetPatterns?: readonly RegExp[] | undefined;
    readonly cssAssetExtensions?: readonly string[] | undefined;
    readonly excludePatterns?: readonly (string | RegExp)[] | undefined;
  } | undefined;
}

export interface TypeFerryConfig {
  readonly application?: ApplicationIdentity | undefined;
  readonly client?: {
    readonly targets?: { readonly ios?: IosApplicationTarget | undefined } | undefined;
    readonly targetAliases?: readonly ClientTargetAlias[] | undefined;
  } | undefined;
  readonly extensions?: ApplicationToolingExtensions | undefined;
  readonly hooks?: HooksConfig | undefined;
  readonly development?: {
    readonly host?: string | undefined;
    readonly allowedHosts?: readonly string[] | undefined;
    readonly clientPort?: number | undefined;
    readonly serverPort?: number | undefined;
    readonly serverEnvironmentFile?: string | undefined;
    readonly proxyRoutes?: readonly DevelopmentProxyRoute[] | undefined;
  } | undefined;
  readonly build?: {
    readonly target?: string | undefined;
    readonly sourceMaps?: boolean | undefined;
    readonly server?: {
      readonly external?: readonly string[] | undefined;
    } | undefined;
    readonly pwa?: PwaBuildConfig | undefined;
  } | undefined;
  readonly test?: {
    readonly teardownTimeout?: number | undefined;
    readonly unit?: {
      readonly timeout?: number | undefined;
    } | undefined;
    readonly integration?: {
      readonly timeout?: number | undefined;
      readonly hookTimeout?: number | undefined;
      readonly ciHookTimeout?: number | undefined;
    } | undefined;
    readonly browser?: {
      readonly browser?: BrowserName | undefined;
      readonly maxWorkers?: number | undefined;
      readonly ciMaxWorkers?: number | undefined;
      readonly ciExitOnComplete?: boolean | undefined;
    } | undefined;
  } | undefined;
  readonly typecheck?: TypecheckConfig | undefined;
  readonly migrations?: MigrationsConfig | undefined;
}

export interface ResolvedApplicationConfig {
  readonly application?: ApplicationIdentity;
  readonly client: {
    readonly targets: { readonly ios?: IosApplicationTarget };
    readonly targetAliases: readonly ClientTargetAlias[];
  };
  readonly root: string;
  readonly paths: {
    readonly client: string;
    readonly common: string;
    readonly server: string;
    readonly tests: string;
    readonly output: string;
  };
  readonly development: {
    readonly host: string;
    readonly allowedHosts: readonly string[];
    readonly clientPort: number;
    readonly serverPort: number;
    readonly serverEnvironmentFile: string;
    readonly proxyRoutes: readonly ResolvedDevelopmentProxyRoute[];
  };
  readonly build: {
    readonly target: string;
    readonly sourceMaps: boolean;
    readonly server: {
      readonly external: readonly string[];
    };
    readonly pwa?: {
      readonly enabled: boolean;
      readonly entry: string;
      readonly outfile: string;
      readonly targets: readonly ApplicationTarget[];
      readonly revisionDefine: string;
      readonly warmUrlsDefine: string;
      readonly warmUrls: {
        readonly extra?: readonly string[];
        readonly rootAssetPatterns?: readonly RegExp[];
        readonly cssAssetExtensions?: readonly string[];
        readonly excludePatterns?: readonly (string | RegExp)[];
      };
    };
  };
  readonly test: {
    readonly teardownTimeout: number;
    readonly unit: {
      readonly timeout: number;
    };
    readonly integration: {
      readonly timeout: number;
      readonly hookTimeout?: number;
      readonly ciHookTimeout: number;
    };
    readonly browser: {
      readonly browser: BrowserName;
      readonly maxWorkers?: number;
      readonly ciMaxWorkers: number;
      readonly ciExitOnComplete: boolean;
    };
  };
  readonly typecheck: {
    readonly projects: readonly TypecheckProjectEntry[];
    readonly groups: Readonly<Record<string, readonly string[]>>;
    readonly defaultGroup?: string;
    readonly concurrency?: number;
    readonly incremental: boolean;
    readonly cacheDir: string;
    readonly engine: TypecheckEngine;
    readonly maxOldSpaceSizeMb?: number;
  };
  readonly hooks: ResolvedHooksConfig;
  readonly migrations: {
    readonly dir: string;
    readonly importPath: string;
    readonly symbol: string;
  };
  readonly extensions: ApplicationToolingExtensions;
}

const browserNameSchema = z.enum(["chromium", "firefox", "webkit"]);
const positivePortSchema = z.number().int().min(1).max(65_535);
const packageManifestSchema = z.object({
  dependencies: z.record(z.string(), z.string()).optional(),
  devDependencies: z.record(z.string(), z.string()).optional(),
});
const serverExternalSchema = z
  .array(
    z
      .string()
      .min(1)
      .refine(isPackageSpecifier, "Expected an npm package specifier"),
  )
  .refine((values) => new Set(values).size === values.length, {
    message: "Server external package specifiers must not contain duplicates",
  });
const proxyPathPrefixSchema = z.string().regex(/^\/(?!$)[^?#]*[^/]$/u, {
  error:
    "pathPrefix must be a non-root path without a query, fragment, or trailing slash",
});
const proxyRouteSchema = z
  .object({
    pathPrefix: proxyPathPrefixSchema,
    hostnames: z.array(z.string().regex(/^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/iu))
      .min(1).optional(),
    preserveHostHeader: z.boolean().optional(),
    rewriteLocalhostCookies: z.boolean().optional(),
  })
  .strict();
const extensionsSchema = z
  .object({
    vite: z.custom<NonNullable<ApplicationToolingExtensions['vite']>>(
      value => typeof value === 'function',
    ).optional(),
    serverBuild: z.custom<NonNullable<ApplicationToolingExtensions['serverBuild']>>(
      value => typeof value === 'function',
    ).optional(),
    test: z.custom<NonNullable<ApplicationToolingExtensions['test']>>(
      value => typeof value === 'function',
    ).optional(),
    afterBuild: z.custom<NonNullable<ApplicationToolingExtensions['afterBuild']>>(
      value => typeof value === 'function',
    ).optional(),
  })
  .strict();
const httpsOriginSchema = z.string().refine(value => {
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && url.origin === value && !url.username && !url.password;
  } catch { return false; }
}, 'Expected an HTTPS origin without credentials, path, query or fragment');
const permissionSchema = z.object({ purpose: z.string().trim().min(1) }).strict();
const nativeOptionStringSchema = z.string().trim().min(1).refine(
  value => !value.includes('\0'),
  'Native configuration values must not contain null bytes',
);
const iosXcodeSchema = z.object({
  project: nativeOptionStringSchema.refine(value => value.endsWith('.xcodeproj'), 'Expected an .xcodeproj path').optional(),
  workspace: nativeOptionStringSchema.refine(value => value.endsWith('.xcworkspace'), 'Expected an .xcworkspace path').optional(),
  scheme: nativeOptionStringSchema.optional(),
  configuration: nativeOptionStringSchema.optional(),
  derivedDataPath: nativeOptionStringSchema.optional(),
}).strict().refine(value => value.project === undefined || value.workspace === undefined, 'Select either an Xcode project or workspace, not both');
const iosSimulatorSchema = z.object({ device: nativeOptionStringSchema.optional() }).strict();
const iosPlistPathSchema = nativeOptionStringSchema.refine(
  value => value.endsWith('.plist'),
  'Expected a .plist path',
);
const iosReleaseEntitlementsSchema = z.object({
  getTaskAllow: z.boolean().optional(),
  betaReportsActive: z.boolean().optional(),
  associatedDomains: z.array(nativeOptionStringSchema).min(1).optional(),
}).strict();
const iosReleaseSchema = z.object({
  outputDir: nativeOptionStringSchema.optional(),
  sourcePackagesDir: nativeOptionStringSchema.optional(),
  configuration: nativeOptionStringSchema.optional(),
  exportOptionsPlist: iosPlistPathSchema.optional(),
  uploadOptionsPlist: iosPlistPathSchema.optional(),
  teamId: z.string().regex(/^[A-Z0-9]{10}$/u, 'Expected a 10-character Apple Team ID').optional(),
  nonExemptEncryption: z.boolean().optional(),
  entitlements: iosReleaseEntitlementsSchema.optional(),
}).strict();
const hookCommandTokenSchema = z
  .string()
  .trim()
  .min(1)
  .refine((value) => !value.includes("\0"), "Hook commands must not contain null bytes");
const hookCommandSchema = z.union([
  hookCommandTokenSchema,
  z.array(hookCommandTokenSchema).min(1),
]);
const hookExtensionSchema = z
  .string()
  .regex(/^\.[a-z0-9]+$/iu, 'Expected a file extension starting with "."');
const typecheckIdentifierSchema = z
  .string()
  .trim()
  .regex(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u, 'Expected an identifier using letters, numbers, ".", "_", or "-"');
const typecheckEngineSchema = z.enum(['tsc', 'tsgo']);
const typecheckProjectModeSchema = z.enum(['noEmit', 'build']);
const relativeContainedPathSchema = nativeOptionStringSchema
  .refine(
    (value) => !path.isAbsolute(value) && !/^[a-zA-Z]:[\\/]/u.test(value) && !value.startsWith('\\'),
    'Expected a relative path contained within the application root',
  )
  .transform(normalizeRelativePath)
  .refine(
    (value) => value !== '' && value !== '.' && value !== '..' && !value.startsWith('../'),
    'Expected a relative path contained within the application root',
  );
const typecheckProjectObjectSchema = z
  .object({
    path: relativeContainedPathSchema,
    name: typecheckIdentifierSchema.optional(),
    groups: z.array(typecheckIdentifierSchema).optional(),
    maxOldSpaceSizeMb: z.number().int().positive().optional(),
    mode: typecheckProjectModeSchema.optional(),
    engine: typecheckEngineSchema.optional(),
    incremental: z.boolean().optional(),
  })
  .strict();
const typecheckProjectEntrySchema = z.union([
  relativeContainedPathSchema,
  typecheckProjectObjectSchema,
]);
const typecheckGroupMemberSchema = nativeOptionStringSchema.refine(
  (value) => !path.isAbsolute(value) && !value.startsWith('..'),
  'Expected a project name or relative tsconfig path',
);
const preCommitTypecheckObjectSchema = z
  .object({
    mode: z.enum(['full', 'staged']).optional(),
    group: typecheckIdentifierSchema.optional(),
  })
  .strict();
const preCommitHookSchema = z
  .object({
    format: z.boolean().optional(),
    lint: z.boolean().optional(),
    typecheck: z
      .union([z.boolean(), hookCommandSchema, preCommitTypecheckObjectSchema])
      .optional(),
    formatExtensions: z.array(hookExtensionSchema).optional(),
    lintExtensions: z.array(hookExtensionSchema).optional(),
    commands: z.array(hookCommandSchema).optional(),
  })
  .strict();
const hooksSchema = z
  .object({
    runner: z.array(hookCommandTokenSchema).min(1).optional(),
    preCommit: z.union([z.boolean(), preCommitHookSchema]).optional(),
    postCommit: z.array(hookCommandSchema).optional(),
    prePush: z.array(hookCommandSchema).optional(),
  })
  .strict();
const configSchema = z
  .object({
    application: z.object({
      id: z.string().regex(/^[a-zA-Z][a-zA-Z0-9-]*(\.[a-zA-Z][a-zA-Z0-9-]*)+$/u),
      name: z.string().trim().min(1),
    }).strict().optional(),
    client: z.object({
      targets: z.object({ ios: z.object({
        runtime: z.literal('capacitor'),
        xcode: iosXcodeSchema.optional(),
        simulator: iosSimulatorSchema.optional(),
        release: iosReleaseSchema.optional(),
        backend: z.object({ origin: httpsOriginSchema }).strict(),
        permissions: z.object({ camera: permissionSchema.optional(), microphone: permissionSchema.optional() }).strict().optional(),
      }).strict().optional() }).strict().optional(),
      targetAliases: z.array(
        z.object({
          find: z.union([nativeOptionStringSchema, z.instanceof(RegExp)]),
          web: nativeOptionStringSchema,
          ios: nativeOptionStringSchema,
        }).strict(),
      ).optional(),
    }).strict().optional(),
    extensions: extensionsSchema.optional(),
    development: z
      .object({
        host: z
          .string()
          .trim()
          .min(1)
          .refine((value) => !/[\r\n\0]/u.test(value), {
            message: "development.host must not contain control characters",
          })
          .optional(),
        allowedHosts: z
          .array(
            z
              .string()
              .trim()
              .min(1)
              .refine(
                (value) =>
                  value !== "*" &&
                  value !== "0.0.0.0" &&
                  !/[\s\r\n\0/]/u.test(value),
                { message: "Invalid hostname in development.allowedHosts" },
              ),
          )
          .optional(),
        clientPort: positivePortSchema.optional(),
        serverPort: positivePortSchema.optional(),
        serverEnvironmentFile: z.string().min(1).optional(),
        proxyRoutes: z.array(proxyRouteSchema).optional(),
      })
      .strict()
      .optional(),
    build: z
      .object({
        target: z.string().min(1).optional(),
        sourceMaps: z.boolean().optional(),
        server: z
          .object({ external: serverExternalSchema.optional() })
          .strict()
          .optional(),
        pwa: z
          .object({
            enabled: z.boolean().optional(),
            entry: z.string().min(1).optional(),
            outfile: z.string().min(1).optional(),
            targets: z.array(z.enum(["web", "ios"])).optional(),
            revisionDefine: z.string().min(1).optional(),
            warmUrlsDefine: z.string().min(1).optional(),
              warmUrls: z
              .object({
                extra: z.array(z.string().min(1)).optional(),
                rootAssetPatterns: z.array(z.instanceof(RegExp)).optional(),
                cssAssetExtensions: z.array(z.string().min(1)).optional(),
                excludePatterns: z
                  .array(z.union([z.string().min(1), z.instanceof(RegExp)]))
                  .optional(),
              })
              .strict()
              .optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    test: z
      .object({
        teardownTimeout: z.number().int().positive().optional(),
        unit: z
          .object({ timeout: z.number().int().positive().optional() })
          .strict()
          .optional(),
        integration: z
          .object({
            timeout: z.number().int().positive().optional(),
            hookTimeout: z.number().int().positive().optional(),
            ciHookTimeout: z.number().int().positive().optional(),
          })
          .strict()
          .optional(),
        browser: z
          .object({
            browser: browserNameSchema.optional(),
            maxWorkers: z.number().int().positive().optional(),
            ciMaxWorkers: z.number().int().positive().optional(),
            ciExitOnComplete: z.boolean().optional(),
          })
          .strict()
          .optional(),
      })
      .strict()
      .optional(),
    typecheck: z
      .object({
        projects: z.array(typecheckProjectEntrySchema).optional(),
        groups: z.record(typecheckIdentifierSchema, z.array(typecheckGroupMemberSchema)).optional(),
        defaultGroup: typecheckIdentifierSchema.optional(),
        concurrency: z.number().int().positive().optional(),
        incremental: z.boolean().optional(),
        cacheDir: relativeContainedPathSchema.optional(),
        engine: typecheckEngineSchema.optional(),
        maxOldSpaceSizeMb: z.number().int().positive().optional(),
      })
      .strict()
      .superRefine((value, context) => {
        const seenPaths = new Set<string>();
        const seenNames = new Set<string>();
        const declaredGroups = new Set(Object.keys(value.groups ?? {}));

        for (const entry of value.projects ?? []) {
          const entryPath = typeof entry === 'string' ? entry : entry.path;
          if (seenPaths.has(entryPath)) {
            context.addIssue({
              code: 'custom',
              path: ['projects'],
              message: `Duplicate typecheck project path: ${entryPath}`,
            });
          }
          seenPaths.add(entryPath);

          if (typeof entry !== 'string') {
            if (entry.name !== undefined) {
              if (seenNames.has(entry.name)) {
                context.addIssue({
                  code: 'custom',
                  path: ['projects'],
                  message: `Duplicate typecheck project name: ${entry.name}`,
                });
              }
              seenNames.add(entry.name);
            }
            for (const group of entry.groups ?? []) {
              declaredGroups.add(group);
            }
          }
        }

        if (value.defaultGroup !== undefined && !declaredGroups.has(value.defaultGroup)) {
          context.addIssue({
            code: 'custom',
            path: ['defaultGroup'],
            message: `Unknown typecheck defaultGroup: ${value.defaultGroup}`,
          });
        }
      })
      .optional(),
    hooks: hooksSchema.optional(),
    migrations: z
      .object({
        dir: relativeContainedPathSchema.optional(),
        importPath: nativeOptionStringSchema.optional(),
        symbol: z
          .string()
          .trim()
          .regex(
            /^[A-Za-z_$][A-Za-z0-9_$]*$/u,
            'Expected a valid TypeScript identifier for migrations.symbol',
          )
          .optional(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const DEFAULT_APPLICATION_CONFIG = {
  client: {
    targets: {},
    targetAliases: [] as readonly ClientTargetAlias[],
  },
  paths: {
    client: "client",
    common: "common",
    server: "server",
    tests: "test",
    output: "dist",
  },
  development: {
    host: "127.0.0.1",
    allowedHosts: [] as readonly string[],
    clientPort: 8000,
    serverPort: 8002,
    serverEnvironmentFile: ".env.server",
    proxyRoutes: [
      {
        pathPrefix: "/.well-known",
        preserveHostHeader: true,
        rewriteLocalhostCookies: false,
      },
      {
        pathPrefix: "/mcp",
        preserveHostHeader: true,
        rewriteLocalhostCookies: false,
      },
      {
        pathPrefix: "/oauth",
        preserveHostHeader: true,
        rewriteLocalhostCookies: false,
      },
      {
        pathPrefix: "/__h",
        preserveHostHeader: true,
        rewriteLocalhostCookies: true,
      },
    ],
  },
  build: {
    target: "es2023",
    sourceMaps: true,
    server: {
      external: [] as readonly string[],
    },
  },
  test: {
    teardownTimeout: 5_000,
    unit: { timeout: 10_000 },
    integration: { timeout: 30_000, ciHookTimeout: 90_000 },
    browser: {
      browser: "chromium" as BrowserName,
      ciMaxWorkers: 1,
      ciExitOnComplete: true,
    },
  },
  typecheck: {
    projects: [] as readonly TypecheckProjectEntry[],
    groups: {} as Readonly<Record<string, readonly string[]>>,
    incremental: true,
    cacheDir: DEFAULT_TYPECHECK_CACHE_DIR,
    engine: "tsc" as TypecheckEngine,
  },
  hooks: {
    runner: [] as readonly string[],
    preCommit: {
      enabled: true,
      format: true,
      lint: true,
      typecheck: true,
      formatExtensions: [] as readonly string[],
      lintExtensions: [] as readonly string[],
      commands: [] as readonly HookCommand[],
    },
    postCommit: [] as readonly HookCommand[],
    prePush: [] as readonly HookCommand[],
  },
  migrations: {
    dir: "server/migrations",
    importPath: "@/server/migrator",
    symbol: "Migrator",
  },
  extensions: {},
} as const;

/** Provides contextual typing without transforming application configuration. */
export function defineConfig(config: TypeFerryConfig): TypeFerryConfig {
  return config;
}

export function resolveApplicationConfig(
  root: string,
  input: unknown = {},
): ResolvedApplicationConfig {
  const config = configSchema.parse(input);
  if (config.client?.targets?.ios && !config.application) {
    throw new Error('An iOS target requires application id and name');
  }

  return {
    root: path.resolve(root),
    ...(config.application ? { application: config.application } : {}),
    client: {
      targets: config.client?.targets?.ios
        ? { ios: config.client.targets.ios }
        : {},
      targetAliases:
        config.client?.targetAliases ??
        DEFAULT_APPLICATION_CONFIG.client.targetAliases,
    },
    paths: DEFAULT_APPLICATION_CONFIG.paths,
    development: {
      host:
        config.development?.host ??
        (process.env["TYPEFERRY_DEV_HOST"]?.trim() ||
          DEFAULT_APPLICATION_CONFIG.development.host),
      allowedHosts: (
        config.development?.allowedHosts ??
        DEFAULT_APPLICATION_CONFIG.development.allowedHosts
      ).map((host) => host.toLowerCase()),
      clientPort:
        config.development?.clientPort ??
        DEFAULT_APPLICATION_CONFIG.development.clientPort,
      serverPort:
        config.development?.serverPort ??
        DEFAULT_APPLICATION_CONFIG.development.serverPort,
      serverEnvironmentFile:
        config.development?.serverEnvironmentFile ??
        DEFAULT_APPLICATION_CONFIG.development.serverEnvironmentFile,
      proxyRoutes: [
        ...DEFAULT_APPLICATION_CONFIG.development.proxyRoutes,
        ...(config.development?.proxyRoutes ?? []).map((route) => ({
          pathPrefix: route.pathPrefix,
          ...(route.hostnames ? { hostnames: route.hostnames.map(host => host.toLowerCase()) } : {}),
          preserveHostHeader: route.preserveHostHeader ?? false,
          rewriteLocalhostCookies: route.rewriteLocalhostCookies ?? false,
        })),
      ],
    },
    build: {
      target: config.build?.target ?? DEFAULT_APPLICATION_CONFIG.build.target,
      sourceMaps:
        config.build?.sourceMaps ?? DEFAULT_APPLICATION_CONFIG.build.sourceMaps,
      server: {
        external:
          config.build?.server?.external ??
          DEFAULT_APPLICATION_CONFIG.build.server.external,
      },
      ...(config.build?.pwa
        ? {
            pwa: {
              enabled: config.build.pwa.enabled ?? true,
              entry: config.build.pwa.entry ?? "client/sw.ts",
              outfile: config.build.pwa.outfile ?? "sw.js",
              targets: config.build.pwa.targets ?? ["web"],
              revisionDefine: config.build.pwa.revisionDefine ?? "__COMMIT_HASH__",
              warmUrlsDefine:
                config.build.pwa.warmUrlsDefine ?? "__OFFLINE_SHELL_WARM_URLS__",
              warmUrls: {
                ...(config.build.pwa.warmUrls?.extra
                  ? { extra: config.build.pwa.warmUrls.extra }
                  : {}),
                ...(config.build.pwa.warmUrls?.rootAssetPatterns
                  ? {
                      rootAssetPatterns:
                        config.build.pwa.warmUrls.rootAssetPatterns,
                    }
                  : {}),
                ...(config.build.pwa.warmUrls?.cssAssetExtensions
                  ? {
                      cssAssetExtensions:
                        config.build.pwa.warmUrls.cssAssetExtensions,
                    }
                  : {}),
                ...(config.build.pwa.warmUrls?.excludePatterns
                  ? { excludePatterns: config.build.pwa.warmUrls.excludePatterns }
                  : {}),
              },
            },
          }
        : {}),
    },
    test: {
      teardownTimeout:
        config.test?.teardownTimeout ??
        DEFAULT_APPLICATION_CONFIG.test.teardownTimeout,
      unit: {
        timeout:
          config.test?.unit?.timeout ??
          DEFAULT_APPLICATION_CONFIG.test.unit.timeout,
      },
      integration: {
        timeout:
          config.test?.integration?.timeout ??
          DEFAULT_APPLICATION_CONFIG.test.integration.timeout,
        ...(config.test?.integration?.hookTimeout !== undefined
          ? { hookTimeout: config.test.integration.hookTimeout }
          : {}),
        ciHookTimeout:
          config.test?.integration?.ciHookTimeout ??
          DEFAULT_APPLICATION_CONFIG.test.integration.ciHookTimeout,
      },
      browser: {
        browser:
          config.test?.browser?.browser ??
          DEFAULT_APPLICATION_CONFIG.test.browser.browser,
        ...(config.test?.browser?.maxWorkers !== undefined
          ? { maxWorkers: config.test.browser.maxWorkers }
          : {}),
        ciMaxWorkers:
          config.test?.browser?.ciMaxWorkers ??
          DEFAULT_APPLICATION_CONFIG.test.browser.ciMaxWorkers,
        ciExitOnComplete:
          config.test?.browser?.ciExitOnComplete ??
          DEFAULT_APPLICATION_CONFIG.test.browser.ciExitOnComplete,
      },
    },
    typecheck: {
      projects:
        config.typecheck?.projects ??
        DEFAULT_APPLICATION_CONFIG.typecheck.projects,
      groups:
        config.typecheck?.groups ??
        DEFAULT_APPLICATION_CONFIG.typecheck.groups,
      ...(config.typecheck?.defaultGroup !== undefined
        ? { defaultGroup: config.typecheck.defaultGroup }
        : {}),
      ...(config.typecheck?.concurrency !== undefined
        ? { concurrency: config.typecheck.concurrency }
        : {}),
      incremental:
        config.typecheck?.incremental ??
        DEFAULT_APPLICATION_CONFIG.typecheck.incremental,
      cacheDir:
        config.typecheck?.cacheDir ??
        DEFAULT_APPLICATION_CONFIG.typecheck.cacheDir,
      engine:
        config.typecheck?.engine ??
        DEFAULT_APPLICATION_CONFIG.typecheck.engine,
      ...(config.typecheck?.maxOldSpaceSizeMb !== undefined
        ? { maxOldSpaceSizeMb: config.typecheck.maxOldSpaceSizeMb }
        : {}),
    },
    hooks: resolveHooksConfig(config.hooks),
    migrations: {
      dir:
        config.migrations?.dir ?? DEFAULT_APPLICATION_CONFIG.migrations.dir,
      importPath:
        config.migrations?.importPath ??
        DEFAULT_APPLICATION_CONFIG.migrations.importPath,
      symbol:
        config.migrations?.symbol ??
        DEFAULT_APPLICATION_CONFIG.migrations.symbol,
    },
    extensions: config.extensions ?? {},
  };
}

function resolveHooksConfig(hooks: HooksConfig | undefined): ResolvedHooksConfig {
  return {
    runner: hooks?.runner ?? DEFAULT_APPLICATION_CONFIG.hooks.runner,
    preCommit: resolvePreCommitHookConfig(hooks?.preCommit),
    postCommit: hooks?.postCommit ?? DEFAULT_APPLICATION_CONFIG.hooks.postCommit,
    prePush: hooks?.prePush ?? DEFAULT_APPLICATION_CONFIG.hooks.prePush,
  };
}

function resolvePreCommitHookConfig(
  preCommit: HooksConfig["preCommit"],
): ResolvedPreCommitHookConfig {
  if (preCommit === false) {
    return {
      enabled: false,
      format: false,
      lint: false,
      typecheck: false,
      formatExtensions: [],
      lintExtensions: [],
      commands: [],
    };
  }

  if (preCommit === true || preCommit === undefined) {
    return { ...DEFAULT_APPLICATION_CONFIG.hooks.preCommit };
  }

  return {
    enabled: true,
    format: preCommit.format ?? DEFAULT_APPLICATION_CONFIG.hooks.preCommit.format,
    lint: preCommit.lint ?? DEFAULT_APPLICATION_CONFIG.hooks.preCommit.lint,
    typecheck: resolvePreCommitTypecheckSetting(preCommit.typecheck),
    formatExtensions: (preCommit.formatExtensions ?? []).map((extension) =>
      extension.toLowerCase(),
    ),
    lintExtensions: (preCommit.lintExtensions ?? []).map((extension) =>
      extension.toLowerCase(),
    ),
    commands: preCommit.commands ?? [],
  };
}

const SKIP_EXTERNAL_RESOLVE_KEY = Symbol("typeferryConfigSkipExternalResolve");
const IMPORT_META_URL_VAR = "__typeferry_config_import_meta_url__";
const IMPORT_META_DIRNAME_VAR = "__typeferry_config_import_meta_dirname__";
const IMPORT_META_FILENAME_VAR = "__typeferry_config_import_meta_filename__";
const BUNDLED_EXTENSION_PATTERN = /\.(?:json|[cm]?tsx?)$/iu;
const WINDOWS_ABSOLUTE_PATH_PATTERN = /^[a-zA-Z]:[\\/]/u;

/**
 * Loads and validates `typeferry.config.ts` from `root` in memory without
 * writing temporary artifacts into the application workspace.
 */
export async function loadApplicationConfig(
  root: string,
): Promise<ResolvedApplicationConfig> {
  const resolvedRoot = path.resolve(root);
  const configPath = path.join(resolvedRoot, "typeferry.config.ts");

  try {
    await access(configPath);
  } catch {
    return resolveApplicationConfig(resolvedRoot, withEnvironmentOverrides({}));
  }

  const buildResult = await buildConfig({
    absWorkingDir: resolvedRoot,
    entryPoints: [configPath],
    bundle: true,
    format: "esm",
    platform: "node",
    mainFields: ["main"],
    write: false,
    define: {
      "import.meta.url": IMPORT_META_URL_VAR,
      "import.meta.dirname": IMPORT_META_DIRNAME_VAR,
      "import.meta.filename": IMPORT_META_FILENAME_VAR,
    },
    plugins: [
      createRootAliasPlugin(resolvedRoot),
      createExternalPackagesPlugin(),
      createImportMetaPlugin(),
    ],
  });

  const outputFile = buildResult.outputFiles?.[0];
  if (!outputFile) {
    throw new Error(
      `Failed to compile application configuration at ${configPath}: esbuild produced no output`,
    );
  }

  // Appending a unique comment busts Node's ESM module cache across repeated
  // loads of the same configuration file without writing files to disk.
  const bundledSource = `${outputFile.text}\n// typeferry-config-load:${randomUUID()}\n`;
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(bundledSource, "utf8").toString("base64")}`;

  const loadedModule = (await import(moduleUrl)) as {
    default?: unknown;
  };
  const loaded: unknown = loadedModule.default ?? loadedModule;
  const parsed = configSchema.parse(loaded);
  const resolved = resolveApplicationConfig(
    resolvedRoot,
    withEnvironmentOverrides(parsed),
  );
  await validateServerExternalDependencies(resolved);
  return resolved;
}

function createRootAliasPlugin(root: string): EsbuildPlugin {
  return {
    name: "typeferry-config-root-alias",
    setup(build) {
      build.onResolve({ filter: /^@\// }, (args) =>
        build.resolve(`./${args.path.slice(2)}`, {
          resolveDir: root,
          kind: args.kind,
        }),
      );
    },
  };
}

/**
 * Externalizes Node built-ins and installed packages using resolved `file://`
 * URLs so a `data:` ESM module can import hoisted workspace dependencies.
 */
function createExternalPackagesPlugin(): EsbuildPlugin {
  return {
    name: "typeferry-config-external-packages",
    setup(build) {
      // Keep the filter free of the `/u` flag because esbuild uses Go RE2.
      build.onResolve({ filter: /^[^./#]/ }, async (args) => {
        if (
          args.kind === "entry-point" ||
          hasSkipExternalResolveFlag(args.pluginData) ||
          args.path.startsWith("@/") ||
          path.isAbsolute(args.path) ||
          WINDOWS_ABSOLUTE_PATH_PATTERN.test(args.path)
        ) {
          return undefined;
        }

        if (isBuiltin(args.path) || args.path.startsWith("file:")) {
          return { path: args.path, external: true };
        }

        const resolved = await build.resolve(args.path, {
          kind: args.kind,
          resolveDir: args.resolveDir,
          ...(args.importer ? { importer: args.importer } : {}),
          pluginData: { [SKIP_EXTERNAL_RESOLVE_KEY]: true },
        });

        if (resolved.errors.length > 0) {
          return { errors: resolved.errors, warnings: resolved.warnings };
        }

        if (resolved.external) {
          return { path: resolved.path, external: true };
        }

        if (!resolved.path) {
          return undefined;
        }

        // Bundle JSON and TypeScript sources (such as tsconfig path aliases)
        // inline because Node cannot import them directly via `file://`.
        if (BUNDLED_EXTENSION_PATTERN.test(resolved.path)) {
          return { path: resolved.path };
        }

        const isImport =
          args.kind === "import-statement" || args.kind === "dynamic-import";

        return {
          path: isImport ? pathToFileURL(resolved.path).href : resolved.path,
          external: true,
        };
      });
    },
  };
}

/**
 * Injects per-module `import.meta` file constants so bundled modules preserve
 * source-file paths even when executed from an in-memory `data:` module.
 */
function createImportMetaPlugin(): EsbuildPlugin {
  return {
    name: "typeferry-config-import-meta",
    setup(build) {
      // Keep the filter free of the `/u` flag because esbuild uses Go RE2.
      build.onLoad({ filter: /\.[cm]?[jt]sx?$/i, namespace: "file" }, async (args) => {
        const source = await readFile(args.path, "utf8");

        return {
          contents: injectImportMetaPrelude(source, args.path),
          loader: resolveEsbuildLoader(args.path),
          resolveDir: path.dirname(args.path),
        };
      });
    },
  };
}

function injectImportMetaPrelude(source: string, filePath: string): string {
  const normalizedSource = source.startsWith("\uFEFF") ? source.slice(1) : source;
  const prelude =
    `const ${IMPORT_META_URL_VAR} = ${JSON.stringify(pathToFileURL(filePath).href)};` +
    `const ${IMPORT_META_DIRNAME_VAR} = ${JSON.stringify(path.dirname(filePath))};` +
    `const ${IMPORT_META_FILENAME_VAR} = ${JSON.stringify(filePath)};`;

  if (!normalizedSource.startsWith("#!")) {
    return `${prelude}${normalizedSource}`;
  }

  const newlineIndex = normalizedSource.indexOf("\n");
  if (newlineIndex === -1) {
    return `${normalizedSource}\n${prelude}`;
  }

  return (
    normalizedSource.slice(0, newlineIndex + 1) +
    prelude +
    normalizedSource.slice(newlineIndex + 1)
  );
}

function resolveEsbuildLoader(filePath: string): Loader {
  const extension = path.extname(filePath).toLowerCase();

  if (extension === ".tsx") return "tsx";
  if (extension === ".jsx") return "jsx";
  if (extension === ".ts" || extension === ".mts" || extension === ".cts") {
    return "ts";
  }

  return "js";
}

function hasSkipExternalResolveFlag(pluginData: unknown): boolean {
  if (typeof pluginData !== "object" || pluginData === null) {
    return false;
  }

  return Boolean(
    (pluginData as Record<PropertyKey, unknown>)[SKIP_EXTERNAL_RESOLVE_KEY],
  );
}

async function validateServerExternalDependencies(
  config: ResolvedApplicationConfig,
): Promise<void> {
  if (config.build.server.external.length === 0) return;

  const manifestPath = path.join(config.root, "package.json");
  const manifest = packageManifestSchema.parse(
    JSON.parse(await readFile(manifestPath, "utf8")),
  );

  for (const external of config.build.server.external) {
    const packageName = packageNameFromSpecifier(external);
    if (manifest.dependencies?.[packageName] !== undefined) continue;

    if (manifest.devDependencies?.[packageName] !== undefined) {
      throw new Error(
        `Server external "${external}" must be declared in dependencies, not devDependencies`,
      );
    }

    throw new Error(
      `Server external "${external}" must be declared in package.json dependencies`,
    );
  }
}

function isPackageSpecifier(value: string): boolean {
  if (value.includes("*") || value.includes("\\") || value.includes(":")) {
    return false;
  }

  const segments = value.split("/");
  if (value.startsWith("@")) {
    return (
      segments.length >= 2 &&
      isPackageNameSegment(segments[0]?.slice(1) ?? "") &&
      segments.every((segment, index) =>
        index === 0 ? true : isPackageNameSegment(segment),
      )
    );
  }

  return segments.every(isPackageNameSegment);
}

function isPackageNameSegment(value: string): boolean {
  return /^[a-z0-9][a-z0-9._~-]*$/u.test(value);
}

function packageNameFromSpecifier(specifier: string): string {
  const segments = specifier.split("/");
  return specifier.startsWith("@")
    ? `${segments[0]}/${segments[1]}`
    : (segments[0] ?? specifier);
}

/**
 * Validates an explicit browser override string such as `VITEST_BROWSER`.
 */
export function parseBrowserName(raw: string): BrowserName {
  return browserNameSchema.parse(raw.trim());
}

function resolvePreCommitTypecheckSetting(
  setting: PreCommitHookConfig['typecheck'],
): ResolvedPreCommitTypecheckSetting {
  if (setting === undefined) {
    return DEFAULT_APPLICATION_CONFIG.hooks.preCommit.typecheck;
  }
  if (typeof setting === 'boolean' || typeof setting === 'string' || Array.isArray(setting)) {
    return setting;
  }
  const objectSetting = setting as PreCommitTypecheckConfig;
  return {
    mode: objectSetting.mode ?? 'full',
    ...(objectSetting.group !== undefined ? { group: objectSetting.group } : {}),
  };
}

function normalizeRelativePath(rawPath: string): string {
  const posixPath = rawPath.trim().replaceAll('\\', '/');
  return path.posix.normalize(posixPath).replace(/^\.\//u, '');
}

function withEnvironmentOverrides(config: TypeFerryConfig): TypeFerryConfig {
  let nextConfig = config;

  if (
    nextConfig.development?.serverEnvironmentFile === undefined &&
    process.env["DEVELOP_ENV_FILE"] !== undefined
  ) {
    nextConfig = {
      ...nextConfig,
      development: {
        ...nextConfig.development,
        serverEnvironmentFile: process.env["DEVELOP_ENV_FILE"],
      },
    };
  }

  const rawBrowserOverride = process.env["VITEST_BROWSER"]?.trim();
  if (rawBrowserOverride) {
    nextConfig = {
      ...nextConfig,
      test: {
        ...nextConfig.test,
        browser: {
          ...nextConfig.test?.browser,
          browser: parseBrowserName(rawBrowserOverride),
        },
      },
    };
  }

  return nextConfig;
}
