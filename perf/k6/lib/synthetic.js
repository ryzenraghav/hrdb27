// Synthetic test data shared by the k6 scripts and the Node seeding tool (plain ES module, no imports).
// Every value is invented: names are "Synthetic ...", e-mail domains are example.com/example.org
// (reserved, RFC 2606) and phone numbers come from fixed blocks per purpose, so a run can never
// collide with the seeded contacts:
//   9xxxxxxxxx  seeded contacts (tools/seed-data.mjs)
//   8xxxxxxxxx  CSV import tests (focused/csv-import.js), block chosen per run
//   7xxxxxxxxx  contacts created by load and write tests, block chosen per run
//   6xxxxxxxxx  rate-limit and smoke previews (never committed)

/** Small deterministic PRNG (mulberry32), so the seeded data set is the same on every run. */
export function prng(seed) {
  let a = seed >>> 0;
  return function next() {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const pick = (rnd, list) => list[Math.floor(rnd() * list.length)];

const WORDS = ['Synthetic', 'Example', 'Placeholder', 'Sample', 'Mock', 'Dummy'];
const KINDS = ['Systems', 'Technologies', 'Analytics', 'Infotech', 'Labs', 'Solutions', 'Networks', 'Software', 'Industries', 'Engineering'];
const AREAS = ['Guindy', 'Sriperumbudur', 'Tambaram', 'Siruseri', 'Ambattur', 'Porur', 'Velachery', 'Taramani'];

/** One of 300 synthetic company names, so company filters and search find several contacts. */
export function companyName(k) {
  const i = k % 300;
  return `${WORDS[i % WORDS.length]} ${KINDS[Math.floor(i / WORDS.length) % KINDS.length]} ${String(i).padStart(3, '0')}`;
}

/** A canonical 10-digit number: prefix digit (6-9) followed by n in nine digits. */
export function phoneFor(prefix, n) {
  if (n < 0 || n > 999999999) throw new Error('phone block out of range');
  return `${prefix}${String(n).padStart(9, '0')}`;
}

export const STATUSES = [
  'Not contacted', 'Email sent', 'Awaiting response', 'Call postponed', 'Accepted invite',
  'Called declined', 'Emailed declined', 'Wrong number', 'Not reachable',
];
/** How statuses are spread a few weeks into a placement season (weights sum to 100). */
const STATUS_WEIGHTS = [22, 18, 16, 8, 14, 7, 5, 4, 6];
export function weightedStatus(rnd) {
  let r = rnd() * 100;
  for (let i = 0; i < STATUSES.length; i += 1) { r -= STATUS_WEIGHTS[i]; if (r <= 0) return STATUSES[i]; }
  return STATUSES[0];
}

/** One contact as an import row (template columns). */
export function contactRow(rnd, k, phone) {
  return {
    hr_name: `Synthetic HR ${k}`,
    phone,
    email: rnd() < 0.85 ? `hr${k}@corp${k % 300}.example.com` : '',
    company: companyName(k + Math.floor(rnd() * 7)),
    interview_mode: rnd() < 0.3 ? '' : (rnd() < 0.6 ? 'Online' : 'Offline'),
    hr_count: String(1 + Math.floor(rnd() * 4)),
    transport: pick(rnd, ['None', 'None', 'Own', 'Required']),
    internship: rnd() < 0.35 ? 'Yes' : 'No',
    address: rnd() < 0.5 ? `Block ${1 + Math.floor(rnd() * 9)}, Synthetic Park, ${pick(rnd, AREAS)}, Chennai` : '',
  };
}

const COLUMNS = ['hr_name', 'phone', 'email', 'company', 'interview_mode', 'hr_count', 'transport', 'internship', 'address'];
const cell = (v) => (/[",\r\n]/.test(v) ? `"${v.replace(/"/g, '""')}"` : v);

/** RFC 4180 text with the template header and CRLF line ends. */
export function toCsv(rows) {
  return [COLUMNS.join(','), ...rows.map((r) => COLUMNS.map((c) => cell(r[c] ?? '')).join(','))].join('\r\n') + '\r\n';
}

/**
 * A realistic upload: mostly new rows, about 5% invalid (bad phone or missing company) and about 3%
 * repeated inside the file, so the preview exercises every row outcome.
 */
export function importFile(seed, count, phonePrefix, phoneBase) {
  const rnd = prng(seed);
  const rows = [];
  for (let i = 0; i < count; i += 1) {
    const r = rnd();
    if (r < 0.03 && rows.length > 0) { rows.push({ ...rows[Math.floor(rnd() * rows.length)] }); continue; }
    const row = contactRow(rnd, phoneBase + i, phoneFor(phonePrefix, phoneBase + i));
    if (r > 0.97) row.phone = '12345';
    else if (r > 0.95) row.company = '';
    rows.push(row);
  }
  return toCsv(rows);
}

/** Today in Asia/Kolkata as YYYY-MM-DD, shifted by `days`. */
export function istDate(days = 0) {
  return new Date(Date.now() + 5.5 * 3600000 + days * 86400000).toISOString().slice(0, 10);
}

export const NOTES = [
  'Synthetic note: asked to call back after the campus drive schedule is out.',
  'Synthetic note: shared the brochure by e-mail.',
  'Synthetic note: HR prefers an online round first.',
  'Synthetic note: follow up with the second HR contact.',
  'Synthetic note: waiting for the hiring plan for next quarter.',
];
