import type { PluginOption } from "vite";

import { createDecoratorTransformPlugin } from "./src/application/decorator-transform.ts";

/** Transforms TC39 decorators consistently across Vite-backed test projects. */
export function decoratorTransform(): PluginOption {
  return createDecoratorTransformPlugin();
}
