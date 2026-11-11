/**
 * One writer at a time per data folder for the relay's people and SSO files. Sign-in provisioning, SCIM and the owner's
 * workspace push each read a file, change it and write it back; run through `serial` they cannot overwrite each other.
 */
const chains = new Map<string, Promise<unknown>>()

export function serial<T>(dataDir: string, work: () => Promise<T>): Promise<T> {
  const run = (chains.get(dataDir) ?? Promise.resolve()).then(work, work)
  const tail = run.catch(() => undefined)
  chains.set(dataDir, tail)
  void tail.then(() => {
    if (chains.get(dataDir) === tail) chains.delete(dataDir)
  })
  return run
}
