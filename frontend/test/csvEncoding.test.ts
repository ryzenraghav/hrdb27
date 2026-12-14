// QA-01 (Phase 2): reading an uploaded CSV's bytes without silently damaging names.
// Run from frontend/:  node --experimental-strip-types --test "test/*.test.ts"
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import { decodeCsvBytes, encodingNotice, SAVE_AS_UTF8 } from '../src/lib/csvEncoding.ts'

const HEADER = 'hr_name,phone,company\r\n'
const NAMES = 'René Dupont,9876543210,Société Générale\r\nZoë Müller,9876543211,Crème Brûlée Pvt Ltd\r\nFrançois Œuvre,9876543212,“Quoted” — Café € Ltd\r\n'

const utf8 = (s: string) => new TextEncoder().encode(s)
const withBom = (b: Uint8Array) => Uint8Array.from([0xef, 0xbb, 0xbf, ...b])

/** What Excel writes for "CSV (Comma delimited)" on Windows: one byte per character, Windows-1252. */
function cp1252(s: string): Uint8Array {
  const high: Record<string, number> = { '€': 0x80, '‚': 0x82, '„': 0x84, '…': 0x85, 'Œ': 0x8c, '‘': 0x91, '’': 0x92, '“': 0x93, '”': 0x94, '–': 0x96, '—': 0x97, 'œ': 0x9c }
  return Uint8Array.from([...s].map((ch) => {
    if (high[ch] !== undefined) return high[ch]
    const c = ch.charCodeAt(0)
    if (c > 0xff || (c >= 0x80 && c <= 0x9f)) throw new Error(`not in Windows-1252: ${ch}`)
    return c
  }))
}

function utf16(s: string, le: boolean, bom = true): Uint8Array {
  const out: number[] = bom ? (le ? [0xff, 0xfe] : [0xfe, 0xff]) : []
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i)
    out.push(...(le ? [c & 0xff, c >> 8] : [c >> 8, c & 0xff]))
  }
  return Uint8Array.from(out)
}

function ok(r: ReturnType<typeof decodeCsvBytes>) {
  assert.equal(r.ok, true, r.ok ? '' : r.message)
  return r as Extract<typeof r, { ok: true }>
}
function refused(r: ReturnType<typeof decodeCsvBytes>) {
  assert.equal(r.ok, false)
  const m = (r as Extract<typeof r, { ok: false }>).message
  assert.ok(m.includes(SAVE_AS_UTF8), 'says how to save the file')
  return m
}

describe('decodeCsvBytes: files that can be read', () => {
  test('UTF-8 (Excel "CSV UTF-8", Google Sheets): accented names kept exactly', () => {
    const r = ok(decodeCsvBytes(utf8(HEADER + NAMES)))
    assert.equal(r.encoding, 'utf-8')
    assert.equal(r.text, HEADER + NAMES)
    assert.ok(r.text.includes('René Dupont') && r.text.includes('Société Générale'))
  })

  test('UTF-8 with a byte-order mark: the mark is dropped, the text kept', () => {
    const r = ok(decodeCsvBytes(withBom(utf8(HEADER + NAMES))))
    assert.equal(r.encoding, 'utf-8')
    assert.equal(r.text, HEADER + NAMES)
  })

  test('UTF-8 Tamil and Hindi names', () => {
    const text = `${HEADER}செயற்கை நுண்ணறிவு,9876543210,தமிழ் நிறுவனம்\r\nराहुल शर्मा,9876543211,भारत लिमिटेड\r\n`
    assert.equal(ok(decodeCsvBytes(withBom(utf8(text)))).text, text)
    assert.equal(ok(decodeCsvBytes(utf8(text))).text, text)
  })

  test('Windows-1252 (Excel "CSV (Comma delimited)"): René, Société, €, curly quotes and dashes come back right', () => {
    const r = ok(decodeCsvBytes(cp1252(HEADER + NAMES)))
    assert.equal(r.encoding, 'windows-1252')
    assert.equal(r.text, HEADER + NAMES)
    assert.ok(!r.text.includes('�'))
  })

  test('an ArrayBuffer (what File.arrayBuffer() gives) works the same', () => {
    const bytes = cp1252(HEADER + NAMES)
    const r = ok(decodeCsvBytes(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength)))
    assert.equal(r.text, HEADER + NAMES)
  })

  test('UTF-16 with a byte-order mark, little and big endian', () => {
    const text = `${HEADER}René,9876543210,தமிழ்\r\n`
    assert.equal(ok(decodeCsvBytes(utf16(text, true))).text, text)
    assert.equal(ok(decodeCsvBytes(utf16(text, false))).text, text)
  })

  test('plain ASCII is UTF-8', () => {
    assert.equal(ok(decodeCsvBytes(utf8('hr_name,phone,company\nA,9876543210,B\n'))).encoding, 'utf-8')
  })
})

describe('decodeCsvBytes: files that are refused, never guessed', () => {
  test('a byte Windows-1252 leaves undefined (0x81, 0x8D, 0x8F, 0x90, 0x9D)', () => {
    for (const b of [0x81, 0x8d, 0x8f, 0x90, 0x9d]) {
      refused(decodeCsvBytes(Uint8Array.from([...utf8('hr_name,phone,company\nRen'), 0xe9, b, ...utf8(',9876543210,c\n')])))
    }
  })

  test('a file marked UTF-8 whose bytes are not UTF-8', () => {
    refused(decodeCsvBytes(withBom(cp1252(HEADER + NAMES))))
  })

  test('UTF-16 without a byte-order mark', () => {
    refused(decodeCsvBytes(utf16(HEADER + 'Rene,9876543210,c\r\n', true, false)))
  })

  test('UTF-8 text that already holds "�" from an earlier bad conversion', () => {
    const m = refused(decodeCsvBytes(utf8(`${HEADER}Ren�,9876543210,Soci�t�\r\n`)))
    assert.ok(m.includes('lost'))
  })
})

describe('encodingNotice', () => {
  test('only a Windows-1252 file gets the note about non-Western letters', () => {
    assert.equal(encodingNotice('utf-8'), null)
    assert.equal(encodingNotice('utf-16le'), null)
    assert.match(encodingNotice('windows-1252') ?? '', /CSV UTF-8/)
  })
})
