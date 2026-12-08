import { transform } from 'esbuild'
import type { PluginOption } from 'vite'

const TS_FILE_PATTERN = /\.(?:ts|tsx)$/u
const NODE_MODULES_PATTERN = /(?:^|[\\/])node_modules(?:[\\/]|$)/u
const DECORATOR_LINE_PATTERN =
  /(?:^|[\n;{])[ \t]*(?:export[ \t]+(?:default[ \t]+)?)?@[A-Za-z_$]/u

/**
 * Transforms TC39 `2023-11` decorators in `.ts`/`.tsx` modules using `esbuild`
 * so Vite-backed test projects share the same compiler pipeline as `typeferry build`.
 */
export function createDecoratorTransformPlugin(): PluginOption {
  return {
    name: 'typeferry-decorator-transform',
    enforce: 'pre',
    async transform(code: string, id: string) {
      const cleanId = id.split('?', 1)[0] ?? id

      if (
        !TS_FILE_PATTERN.test(cleanId) ||
        NODE_MODULES_PATTERN.test(cleanId) ||
        !DECORATOR_LINE_PATTERN.test(code)
      ) {
        return null
      }

      const isTsx = cleanId.endsWith('.tsx')
      const result = await transform(code, {
        loader: isTsx ? 'tsx' : 'ts',
        ...(isTsx ? { jsx: 'automatic' as const } : {}),
        sourcefile: cleanId,
        sourcemap: true,
        target: 'es2022',
        supported: { decorators: false },
        tsconfigRaw: {
          compilerOptions: {
            experimentalDecorators: false,
            useDefineForClassFields: true,
          },
        },
      })

      return {
        code: result.code,
        map: result.map || null,
      }
    },
  }
}
