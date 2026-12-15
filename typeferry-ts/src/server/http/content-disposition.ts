/**
 * Builds an HTTP `Content-Disposition` header safe for non-ASCII filenames.
 *
 * Emits an ASCII-safe quoted `filename` fallback alongside an RFC 5987 UTF-8
 * `filename*` parameter while replacing lone UTF-16 surrogates cleanly.
 */
export function buildContentDisposition(
  filename: string,
  disposition: 'attachment' | 'inline' = 'attachment',
): string {
  const wellFormed = filename.replace(/[\uD800-\uDFFF]/gu, '\uFFFD')
  const ascii = wellFormed
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/[\\"]/g, character => `\\${character}`)
  const encoded = encodeURIComponent(wellFormed).replace(
    /[!'()*]/g,
    character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  )

  return `${disposition}; filename="${ascii}"; filename*=UTF-8''${encoded}`
}
