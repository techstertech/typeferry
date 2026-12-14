import { stableStringify } from './stable-stringify'
import { prepareJsonForStringify } from './to-json-value'

export type StringifyOptions = {
  indent?: boolean | number | string
  canonical?: boolean
}

export const stringify = (item: unknown, options?: StringifyOptions) => {
  const json = prepareJsonForStringify(item)

  const space =
    options?.indent === true
      ? 2
      : ((options?.indent as number | string) ?? undefined)

  if (options?.canonical) {
    return stableStringify(json, space)
  }

  return options?.indent
    ? JSON.stringify(json, null, space)
    : JSON.stringify(json)
}
