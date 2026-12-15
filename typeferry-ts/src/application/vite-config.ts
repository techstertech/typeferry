import path from "node:path";

import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import type { Alias, InlineConfig, PluginOption } from "vite";

import type { ApplicationTarget, ResolvedApplicationConfig } from "./config";
import { createTypeFerryDevProxy } from "./proxy";

const WILDCARD_DEV_HOSTS = new Set(["0.0.0.0", "::", "::0", "*", "true"]);

function resolveAllowedViteHosts(config: ResolvedApplicationConfig): string[] {
  const hosts = new Set<string>(["localhost", ".localhost", "127.0.0.1", "::1"]);
  const configuredHost = config.development.host.trim().toLowerCase();
  if (configuredHost && !WILDCARD_DEV_HOSTS.has(configuredHost)) {
    hosts.add(configuredHost);
  }
  for (const route of config.development.proxyRoutes) {
    for (const hostname of route.hostnames ?? []) {
      hosts.add(hostname.toLowerCase());
    }
  }
  for (const allowedHost of config.development.allowedHosts) {
    hosts.add(allowedHost.toLowerCase());
  }
  return Array.from(hosts);
}

export function createViteConfig(
  config: ResolvedApplicationConfig,
  command: "develop" | "build",
  target: ApplicationTarget = "web",
): InlineConfig {
  const plugins: PluginOption[] = [react(), tailwindcss()];
  if (command === "develop") {
    plugins.unshift(
      createTypeFerryDevProxy(
        config.development.serverPort,
        config.development.proxyRoutes,
      ),
    );
  }

  const viteConfig: InlineConfig = {
    configFile: false,
    root: path.join(config.root, config.paths.client),
    plugins,
    server: {
      allowedHosts: resolveAllowedViteHosts(config),
      host: config.development.host,
      port: config.development.clientPort,
      hmr: { overlay: true },
      watch: {
        ignored: ["**/*.spec.ts", "**/*.spec.tsx"],
      },
    },
    resolve: {
      preserveSymlinks: true,
      alias: resolveClientAliases(config, target),
    },
    build: {
      outDir: path.relative(
        path.join(config.root, config.paths.client),
        path.join(config.root, config.paths.output, "client"),
      ),
      emptyOutDir: true,
      manifest: true,
      target: config.build.target,
      sourcemap: config.build.sourceMaps,
      rollupOptions: {
        input: path.join(config.root, config.paths.client, "index.html"),
      },
    },
  };

  if (target === 'ios') {
    const ios = config.client.targets.ios;
    if (!ios) throw new Error('No iOS application target configured');
    viteConfig.build = { ...viteConfig.build, outDir: '../dist/ios-web' };
    viteConfig.define = { __TYPEFERRY_RUNTIME__: JSON.stringify({ target, backendOrigin: ios.backend.origin }) };
  }
  const extended = config.extensions.vite?.(viteConfig, { command, target }) ?? viteConfig;
  if (target === 'ios' && extended.define?.__TYPEFERRY_RUNTIME__ !== viteConfig.define?.__TYPEFERRY_RUNTIME__) {
    throw new Error('iOS public runtime metadata must be preserved by Vite extensions')
  }
  if (target === 'ios' && extended.build?.outDir !== '../dist/ios-web') {
    throw new Error('iOS output must remain isolated in dist/ios-web');
  }
  return extended;
}

function resolveClientAliases(
  config: ResolvedApplicationConfig,
  target: ApplicationTarget,
): Record<string, string> | Alias[] {
  const baseAliases = {
    react: path.join(config.root, "node_modules", "react"),
    "react-dom": path.join(config.root, "node_modules", "react-dom"),
    "@": config.root,
  };

  if (config.client.targetAliases.length === 0) {
    return baseAliases;
  }

  return [
    ...config.client.targetAliases.map((entry) => ({
      find: entry.find,
      replacement: path.resolve(config.root, entry[target]),
    })),
    ...Object.entries(baseAliases).map(([find, replacement]) => ({
      find,
      replacement,
    })),
  ];
}
