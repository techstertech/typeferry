import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

import { afterEach, describe, expect, it } from 'vitest'

import { createDecoratorTransformPlugin } from './decorator-transform'

interface TransformPluginHook {
  transform(
    code: string,
    id: string,
  ): Promise<{ code: string; map: string | null } | null>
}

function getTransformPlugin(): TransformPluginHook {
  return createDecoratorTransformPlugin() as unknown as TransformPluginHook
}

const temporaryDirectories: string[] = []

afterEach(async () => {
  await Promise.all(
    temporaryDirectories
      .splice(0)
      .map(dir => rm(dir, { force: true, recursive: true })),
  )
})

describe('createDecoratorTransformPlugin', () => {
  it('transforms TC39 2023-11 class and method decorators into runnable ESM', async () => {
    const plugin = getTransformPlugin()
    const source = [
      'const log: string[] = []',
      'function tag(name: string) {',
      '  return function <T>(_target: T, context: DecoratorContext) {',
      '    log.push(`${context.kind}:${name}`)',
      '  }',
      '}',
      "@tag('cls')",
      'export class Sample {',
      "  @tag('run')",
      '  run(): string {',
      "    return log.join(',')",
      '  }',
      '}',
    ].join('\n')

    const transformed = await plugin.transform(source, '/app/sample.ts?v=1')
    expect(transformed).not.toBeNull()
    expect(transformed?.code).not.toContain('@tag')
    expect(transformed?.map).toBeTruthy()

    const dir = await mkdtemp(path.join(os.tmpdir(), 'typeferry-dec-'))
    temporaryDirectories.push(dir)
    const outFile = path.join(dir, 'sample.mjs')
    await writeFile(outFile, transformed!.code)

    const mod = (await import(pathToFileURL(outFile).href)) as {
      Sample: new () => { run(): string }
    }
    expect(new mod.Sample().run()).toBe('method:run,class:cls')
  })

  it('skips non-ts files, node_modules, comments, and string literals', async () => {
    const plugin = getTransformPlugin()

    expect(
      await plugin.transform('@dec class A {}', '/app/sample.js'),
    ).toBeNull()
    expect(
      await plugin.transform(
        '@dec class A {}',
        '/app/node_modules/pkg/index.ts',
      ),
    ).toBeNull()
    expect(
      await plugin.transform(
        '@dec class A {}',
        'C:\\app\\node_modules\\pkg\\index.ts',
      ),
    ).toBeNull()
    const directiveComment = `// @vitest-${'environment jsdom'}`
    expect(
      await plugin.transform(
        `${directiveComment}\nexport const email = 'user@example.com'\n`,
        '/app/plain.ts',
      ),
    ).toBeNull()
  })

  it('transforms decorated tsx files with automatic JSX runtime', async () => {
    const plugin = getTransformPlugin()
    const source = [
      'function track(_target: unknown, _ctx: DecoratorContext) {}',
      '@track',
      'export class Widget {',
      '  render() {',
      '    return <span>ok</span>',
      '  }',
      '}',
    ].join('\n')

    const transformed = await plugin.transform(source, '/app/widget.tsx')
    expect(transformed).not.toBeNull()
    expect(transformed?.code).toContain('react/jsx-runtime')
    expect(transformed?.code).not.toContain('@track')
  })

  it('transforms inline export @decorator class syntax into runnable ESM', async () => {
    const plugin = getTransformPlugin()
    const source = [
      'const events: string[] = []',
      'function tag(name: string) {',
      '  return function <T>(_target: T, context: DecoratorContext) {',
      '    events.push(`${context.kind}:${name}`)',
      '  }',
      '}',
      "export @tag('cls') class InlineExport {",
      "  value = events.join(',')",
      '}',
    ].join('\n')

    const transformed = await plugin.transform(source, '/app/inline-export.ts')
    expect(transformed).not.toBeNull()
    expect(transformed?.code).not.toContain('@tag')

    const dir = await mkdtemp(path.join(os.tmpdir(), 'typeferry-dec-export-'))
    temporaryDirectories.push(dir)
    const outFile = path.join(dir, 'inline-export.mjs')
    await writeFile(outFile, transformed!.code)

    const mod = (await import(pathToFileURL(outFile).href)) as {
      InlineExport: new () => { value: string }
    }
    expect(new mod.InlineExport().value).toBe('class:cls')
  })
})
