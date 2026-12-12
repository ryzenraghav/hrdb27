// Fails the build if any TypeScript source under src/ (or vite.config.ts) is not part of the
// program `tsc -b` type-checks.
//
// Why: inside OneDrive every synced file is a cloud placeholder (a Windows reparse point), and
// TypeScript 7's native compiler skips those when it expands "include". The tsconfigs therefore
// also name their entry files under "files", and everything those import is checked. A file that
// nothing imports would still be skipped silently; this script turns that into a build error.
// It lists names with Node and checks each with statSync, which sees placeholders as regular files.
//
// Run from frontend/:  node scripts/check-ts-inputs.mjs   (part of `npm run build`)
import { execFileSync } from 'node:child_process'
import { readdirSync, statSync } from 'node:fs'
import { join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(fileURLToPath(new URL('..', import.meta.url)))
const tsc = join(root, 'node_modules', 'typescript', 'bin', 'tsc')
const key = (p) => {
  const rel = relative(root, resolve(p)).split(sep).join('/')
  return process.platform === 'win32' ? rel.toLowerCase() : rel
}

/** The files tsc puts in a project's program, relative to frontend/. */
function programFiles(project) {
  const out = execFileSync(process.execPath, [tsc, '-p', project, '--listFilesOnly'], { cwd: root, encoding: 'utf8' })
  return new Set(out.split(/\r?\n/).filter(Boolean).map(key))
}

/**
 * Every .ts / .tsx file under dir, relative to frontend/. Names come from the listing and the
 * file type from statSync: a directory entry reports a OneDrive placeholder as a symbolic link,
 * while stat reports it, correctly, as a regular file.
 */
function sources(dir) {
  return readdirSync(join(root, dir), { recursive: true })
    .map((name) => join(root, dir, name))
    .filter((p) => /\.tsx?$/.test(p) && statSync(p).isFile())
    .map(key)
}

const app = programFiles('tsconfig.app.json')
const node = programFiles('tsconfig.node.json')
const missing = [...sources('src').filter((f) => !app.has(f)), ...(node.has(key('vite.config.ts')) ? [] : ['vite.config.ts'])]

if (missing.length > 0) {
  console.error(`check-ts-inputs: ${missing.length} source file(s) would not be type-checked:`)
  for (const f of missing) console.error(`  ${f}`)
  console.error('Import them from the app, or add them to "files" in tsconfig.app.json.')
  process.exit(1)
}
console.log(`check-ts-inputs: all ${sources('src').length} source files under src/ and vite.config.ts are type-checked`)
