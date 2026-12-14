/**
 * QA-01 (Phase 2): turn the bytes of an uploaded CSV into text without silently damaging it.
 *
 * File.text() always decodes as UTF-8 and replaces every byte it cannot read with U+FFFD, so an
 * Excel "CSV (Comma delimited)" file (Windows-1252 on Indian and Western Windows) turned "René" into
 * "Ren�" and was imported like that. Here, in order:
 *   1. a byte-order mark decides: UTF-8, UTF-16 LE or UTF-16 BE (Excel "Unicode Text" and others);
 *      the bytes must then be valid in that encoding;
 *   2. otherwise the file is read as UTF-8 if every byte is valid UTF-8 (Excel "CSV UTF-8", Google
 *      Sheets, LibreOffice);
 *   3. otherwise as Windows-1252, Excel's ANSI CSV, but only when every byte is defined there
 *      (0x81, 0x8D, 0x8F, 0x90 and 0x9D are not) and the file is not UTF-16 without a mark.
 * Anything else, and text that already contains U+FFFD (letters lost by an earlier conversion), is
 * refused with a message saying how to save the file. The backend refuses such text too
 * (invalid_encoding), whichever client sends it.
 *
 * Windows-1252 is decoded with the table below, not TextDecoder, so the result is the same in every
 * browser and in Node (whose 'windows-1252' decoder is plain Latin-1 in some versions).
 */

export type CsvEncoding = 'utf-8' | 'utf-16le' | 'utf-16be' | 'windows-1252'

export type DecodedCsv =
  | { ok: true; text: string; encoding: CsvEncoding }
  | { ok: false; message: string }

export const SAVE_AS_UTF8 = 'In Excel, use File → Save As → "CSV UTF-8 (Comma delimited)"; in Google Sheets, File → Download → CSV.'

/** Windows-1252 bytes 0x80-0x9F; null marks the five bytes the code page leaves undefined. */
const CP1252_HIGH: readonly (number | null)[] = [
  0x20ac, null, 0x201a, 0x0192, 0x201e, 0x2026, 0x2020, 0x2021, 0x02c6, 0x2030, 0x0160, 0x2039, 0x0152, null, 0x017d, null,
  null, 0x2018, 0x2019, 0x201c, 0x201d, 0x2022, 0x2013, 0x2014, 0x02dc, 0x2122, 0x0161, 0x203a, 0x0153, null, 0x017e, 0x0178,
]

function decodeStrict(bytes: Uint8Array, label: 'utf-8' | 'utf-16le' | 'utf-16be'): string | null {
  try {
    // ignoreBOM false: a leading byte-order mark is consumed, not returned as text.
    return new TextDecoder(label, { fatal: true }).decode(bytes)
  } catch {
    return null
  }
}

function decodeWindows1252(bytes: Uint8Array): string | null {
  const out: string[] = []
  let chunk = ''
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i]!
    if (b >= 0x80 && b <= 0x9f) {
      const cp = CP1252_HIGH[b - 0x80]
      if (cp === null || cp === undefined) return null
      chunk += String.fromCharCode(cp)
    } else {
      chunk += String.fromCharCode(b)
    }
    if (chunk.length >= 8192) {
      out.push(chunk)
      chunk = ''
    }
  }
  out.push(chunk)
  return out.join('')
}

/** UTF-16 text without a byte-order mark: many zero bytes (ASCII letters have a zero partner byte). */
function looksLikeUtf16(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.length, 4096)
  if (n < 2) return false
  let zeros = 0
  for (let i = 0; i < n; i++) if (bytes[i] === 0) zeros++
  return zeros / n > 0.1
}

function refuse(reason: string): DecodedCsv {
  return { ok: false, message: `${reason} ${SAVE_AS_UTF8}` }
}

function accept(text: string, encoding: CsvEncoding): DecodedCsv {
  if (text.includes('�')) {
    return refuse('This file already contains "�" where letters were lost by an earlier conversion, so the names in it cannot be trusted. Fix them in the original and save it again.')
  }
  return { ok: true, text, encoding }
}

export function decodeCsvBytes(input: ArrayBuffer | Uint8Array): DecodedCsv {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input)
  const [b0, b1, b2] = [bytes[0], bytes[1], bytes[2]]

  if (b0 === 0xef && b1 === 0xbb && b2 === 0xbf) {
    const text = decodeStrict(bytes, 'utf-8')
    return text === null ? refuse('This file says it is UTF-8 but contains bytes that are not valid UTF-8.') : accept(text, 'utf-8')
  }
  if ((b0 === 0xff && b1 === 0xfe) || (b0 === 0xfe && b1 === 0xff)) {
    const label = b0 === 0xff ? 'utf-16le' : 'utf-16be'
    const text = decodeStrict(bytes, label)
    return text === null ? refuse('This file says it is UTF-16 but its text cannot be read.') : accept(text, label)
  }

  const utf8 = decodeStrict(bytes, 'utf-8')
  if (utf8 !== null && !looksLikeUtf16(bytes)) return accept(utf8, 'utf-8')

  if (looksLikeUtf16(bytes)) return refuse('This file looks like UTF-16 text without a byte-order mark, which cannot be read safely.')
  const ansi = decodeWindows1252(bytes)
  if (ansi === null) return refuse('This file is not UTF-8 and is not a Windows (Excel) CSV either, so its letters cannot be read safely.')
  return accept(ansi, 'windows-1252')
}

/** A note to show with the preview when the file was not UTF-8; null for UTF-8 and UTF-16. */
export function encodingNotice(encoding: CsvEncoding): string | null {
  if (encoding !== 'windows-1252') return null
  return 'Read as a Windows (Excel "CSV (Comma delimited)") file. Accented letters such as é are kept, but this format cannot hold Tamil or other non-Western letters: Excel saves them as "?". Check the names below; if any show "?", save the file as CSV UTF-8 and upload it again.'
}
