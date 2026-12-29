import { renameSync, writeFileSync, unlinkSync } from 'node:fs'
import { randomUUID } from 'node:crypto'

// Persist reservations synchronously before sending input. Bound the wait
// for transient Windows sharing errors, keeping the old file until rename.
export function saveState(path, state, rename = renameSync) {
  const temp = path + '.' + randomUUID() + '.tmp'
  const data = JSON.stringify(state)
  try {
    // Node disables fsync under --permission (used by the isolated server).
    writeFileSync(temp, data, { flag: 'wx', mode: 0o600, flush: !process.permission })
    for (let attempt = 0; ; ++attempt) {
      try {
        return rename(temp, path)
      } catch (error) {
        if (attempt >= 3 || !['EBUSY', 'EPERM', 'EACCES'].includes(error.code)) throw error
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 << attempt)
      }
    }
  } catch (error) {
    if (error.code !== 'EEXIST') {
      try {
        unlinkSync(temp)
      } catch {}
    }
    throw error
  }
}
