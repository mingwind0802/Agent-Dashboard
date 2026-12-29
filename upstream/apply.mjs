// One source of truth for runtime injection and source builds. Only accept
// the two known targets and unambiguous, complete context in the pinned diff.
import { lstatSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { join, resolve, relative, isAbsolute, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const registry = 'internal/web/static/app/paneRegistry.js'
const worker = 'internal/web/static/sw.js'
const diff = readFileSync(new URL('./agent-deck-web.patch', import.meta.url), 'utf8')
  .replaceAll('\r\n', '\n')

function readHunks(file) {
  const block = diff.split(/^diff --git /m).find(chunk => chunk.startsWith('a/' + file + ' b/' + file + '\n'))
  if (!block) throw Error('Missing Agent Deck patch for ' + file)
  const hunks = block.split(/^@@ -\d+,\d+ \+\d+,\d+ @@\n/m).slice(1)
  if (!hunks.length) throw Error('No patch hunks for ' + file)
  return hunks.map(chunk => {
    const lines = chunk.replace(/\n$/, '').split('\n')
    const side = prefix => lines.filter(line => line.startsWith(' ') || line.startsWith(prefix))
      .map(line => line.slice(1)).join('\n') + '\n'
    return [side('-'), side('+')]
  })
}

function transform(file) {
  const hunks = readHunks(file)
  return function patch(input, reverse = false) {
    const src = String(input)
    let code = src.replaceAll('\r\n', '\n')
    for (const pair of hunks) {
      const [before, after] = reverse ? [pair[1], pair[0]] : pair
      // A pure insertion can leave the old fragment intact inside the new
      // one. Prefer matching the longer side for both apply and reverse.
      if (code.includes(after) && (after.length > before.length || !code.includes(before))) continue
      const i = code.indexOf(before)
      if (i < 0 || i !== code.lastIndexOf(before)) {
        throw Error('Agent Deck Web 源文件与 v1.16.48 不匹配，未应用调度台补丁。' + file)
      }
      code = code.slice(0, i) + after + code.slice(i + before.length)
    }
    return src.includes('\r\n') ? code.replaceAll('\n', '\r\n') : code
  }
}

export const patchRegistry = transform(registry)
export const patchWorker = transform(worker)

function main(argv) {
  const [path, mode = '--apply'] = argv
  if (!path || path.startsWith('-') || argv.length > 2 || !['--apply', '--check', '--reverse'].includes(mode)) {
    throw Error('Usage: node apply.mjs <agent-deck-source-directory> [--check|--apply|--reverse]')
  }
  const root = realpathSync(resolve(path))
  const updates = [[registry, patchRegistry], [worker, patchWorker]].map(([file, patch]) => {
    const target = join(root, file)
    const rel = relative(root, realpathSync(target))
    if (isAbsolute(rel) || rel === '..' || rel.startsWith('..' + sep) || !lstatSync(target).isFile()) {
      throw Error('Unexpected patch target: ' + file)
    }
    const src = readFileSync(target, 'utf8')
    return { target, file, src, next: patch(src, mode === '--reverse') }
  })
  // Check both before touching either. Roll back a partial write on error.
  const edited = []
  try {
    for (const entry of updates) {
      if (entry.src === entry.next) { console.log('unchanged', entry.file); continue }
      if (mode !== '--check') {
        edited.push(entry)
        writeFileSync(entry.target, entry.next)
      }
      console.log(mode.slice(2), entry.file)
    }
  } catch (error) {
    for (const { target, src } of edited) writeFileSync(target, src)
    throw error
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { main(process.argv.slice(2)) }
  catch (error) { console.error(error.message); process.exitCode = 1 }
}
