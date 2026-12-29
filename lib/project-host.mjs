import { posix } from 'node:path'

// Callers already restrict the list to one SSH alias or WSL environment.
// Keep the existing default for terminals outside all registered projects.
export function projectHost(hosts, path) {
  let selected = hosts[0],
    length = 0
  if (!path?.startsWith('/')) return selected
  const directory = posix.join(path, '/')
  for (const host of hosts) {
    if (!host.path?.startsWith('/')) continue
    const prefix = posix.join(host.path, '/')
    if (prefix.length > length && directory.startsWith(prefix)) {
      selected = host
      length = prefix.length
    }
  }
  return selected
}
