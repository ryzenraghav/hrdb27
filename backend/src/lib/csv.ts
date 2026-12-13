/**
 * CSV reading and writing for Stage 4 exports and imports, without a dependency (RFC 4180).
 *
 * Reading: fields separated by commas; a field in double quotes may hold commas, line breaks and
 * doubled quotes (""); CRLF, LF and CR all end a record; a UTF-8 byte-order mark is skipped. A
 * quote inside an unquoted field, text after a closing quote, or a quote left open is an error for
 * the whole file (the file is malformed, so no row of it can be trusted). Limits on the number of
 * records, fields and characters are checked while reading, so a hostile file stops early.
 *
 * Writing: every field is quoted only when it must be; lines end in CRLF; the output starts with a
 * UTF-8 byte-order mark so spreadsheet programs read non-ASCII names correctly. Text cells that a
 * spreadsheet would run as a formula (= + - @, tab, carriage return at the start) are neutralised
 * with a leading apostrophe (CSV formula injection, SECURITY_AND_PERMISSIONS.md).
 */

export const UTF8_BOM = '﻿';

export class CsvError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'CsvError';
    this.code = code;
  }
}

export interface CsvLimits {
  /** Records after the header. */
  maxRecords: number;
  maxFields: number;
  maxFieldLength: number;
}

/**
 * Parses CSV text into records (the header is the first). Blank lines are skipped. `line` is the
 * 1-based physical line on which each record starts, for messages a person can find in the file.
 */
export function parseCsv(text: string, limits: CsvLimits): { records: string[][]; lines: number[] } {
  const src = text.startsWith(UTF8_BOM) ? text.slice(1) : text;
  const records: string[][] = [];
  const lines: number[] = [];
  let field = '';
  let record: string[] = [];
  let quoted = false;      // inside a quoted field
  let wasQuoted = false;   // the current field was quoted (it has ended)
  let line = 1;
  let recordLine = 1;
  let i = 0;

  const pushField = (): void => {
    if (field.length > limits.maxFieldLength) {
      throw new CsvError('field_too_long', `Line ${recordLine}: a value is longer than ${limits.maxFieldLength} characters`);
    }
    record.push(field);
    if (record.length > limits.maxFields) throw new CsvError('too_many_columns', `Line ${recordLine}: more than ${limits.maxFields} columns`);
    field = '';
    wasQuoted = false;
  };
  const pushRecord = (): void => {
    pushField();
    const blank = record.length === 1 && record[0] === '';
    if (!blank) {
      // +1: the header is not counted against the record limit.
      if (records.length >= limits.maxRecords + 1) {
        throw new CsvError('too_many_rows', `The file has more than ${limits.maxRecords} rows`);
      }
      records.push(record);
      lines.push(recordLine);
    }
    record = [];
  };

  while (i < src.length) {
    const ch = src[i]!;
    if (quoted) {
      if (ch === '"') {
        if (src[i + 1] === '"') {
          field += '"';
          i += 2;
          continue;
        }
        quoted = false;
        wasQuoted = true;
        i += 1;
        continue;
      }
      if (ch === '\n' || (ch === '\r' && src[i + 1] !== '\n')) line += 1;
      field += ch;
      i += 1;
      continue;
    }
    if (ch === ',') {
      pushField();
      i += 1;
      continue;
    }
    if (ch === '\r' || ch === '\n') {
      pushRecord();
      i += ch === '\r' && src[i + 1] === '\n' ? 2 : 1;
      line += 1;
      recordLine = line;
      continue;
    }
    if (wasQuoted) throw new CsvError('malformed_csv', `Line ${line}: text after a closing quote`);
    if (ch === '"') {
      if (field !== '') throw new CsvError('malformed_csv', `Line ${line}: a quote inside an unquoted value`);
      quoted = true;
      i += 1;
      continue;
    }
    field += ch;
    i += 1;
  }
  if (quoted) throw new CsvError('malformed_csv', `Line ${recordLine}: a quoted value is not closed`);
  if (field !== '' || record.length > 0 || wasQuoted) pushRecord();
  return { records, lines };
}

/** Characters that make a spreadsheet treat a cell as a formula when they start it. */
const FORMULA_START = /^[=+\-@\t\r]/;

/** A text cell safe to open in a spreadsheet: a leading formula character gets an apostrophe. */
export function neutraliseFormula(value: string): string {
  return FORMULA_START.test(value) ? `'${value}` : value;
}

/** One CSV field: quoted when it holds a comma, quote, line break, or leading/trailing space. */
export function csvField(value: string): string {
  return /[",\r\n]|^\s|\s$/.test(value) ? `"${value.replace(/"/g, '""')}"` : value;
}

export type CsvCell = string | number | boolean | null;

/** A CSV document: BOM, header, rows, CRLF line ends. Text cells are formula-neutralised. */
export function writeCsv(header: readonly string[], rows: Iterable<readonly CsvCell[]>): string {
  const out: string[] = [header.map((h) => csvField(neutraliseFormula(h))).join(',')];
  for (const row of rows) {
    out.push(row.map((cell) => {
      if (cell === null) return '';
      if (typeof cell === 'string') return csvField(neutraliseFormula(cell));
      return String(cell);
    }).join(','));
  }
  return `${UTF8_BOM}${out.join('\r\n')}\r\n`;
}
