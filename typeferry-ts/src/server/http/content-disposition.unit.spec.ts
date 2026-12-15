import { describe, expect, it } from 'vitest'

import { buildContentDisposition } from './content-disposition'

describe('buildContentDisposition', () => {
  it('formats ASCII and inline dispositions safely', () => {
    expect(buildContentDisposition('report.pdf')).toBe(
      `attachment; filename="report.pdf"; filename*=UTF-8''report.pdf`,
    )
    expect(buildContentDisposition('photo.png', 'inline')).toBe(
      `inline; filename="photo.png"; filename*=UTF-8''photo.png`,
    )
  })

  it('encodes UTF-8 filenames, escapes quotes/backslashes, and replaces lone surrogates', () => {
    const header = buildContentDisposition('Matrícula "3"\\a!(b)*.jpg')
    expect(header).toBe(
      `attachment; filename="Matr_cula \\"3\\"\\\\a!(b)*.jpg"; filename*=UTF-8''Matr%C3%ADcula%20%223%22%5Ca%21%28b%29%2A.jpg`,
    )

    const loneSurrogate = buildContentDisposition('bad\uD800name.txt')
    expect(loneSurrogate).toBe(
      `attachment; filename="bad_name.txt"; filename*=UTF-8''bad%EF%BF%BDname.txt`,
    )
  })
})
