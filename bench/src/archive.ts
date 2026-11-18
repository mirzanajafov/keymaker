import { createHash, randomUUID } from 'node:crypto'
import { mkdir, open, readdir, readFile, rename, rm, stat, statfs } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'
import { isMissing } from './paths.ts'

const zip = promisify(gzip)
const unzip = promisify(gunzip)
const roomNeededBytes = 5 * 2 ** 30

const sha256 = (content: Buffer) => createHash('sha256').update(content).digest('hex')

export async function checkArchiveRoom(root: string, neededBytes = roomNeededBytes): Promise<void> {
  await mkdir(root, { recursive: true })
  const { bavail, bsize } = await statfs(root)
  const free = bavail * bsize
  if (free < neededBytes)
    throw new Error(`${root} has ${(free / 2 ** 30).toFixed(1)} GB free, and a session's raw records need ${(neededBytes / 2 ** 30).toFixed(1)} GB`)
}

export async function sameContent(original: Buffer, stored: Buffer, gzippedOnTheWay: boolean): Promise<boolean> {
  const restored = gzippedOnTheWay ? await unzip(stored) : stored
  return restored.length === original.length && sha256(restored) === sha256(original)
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path)
    return true
  } catch (error) {
    if (isMissing(error)) return false
    throw error
  }
}

async function writeSynced(path: string, content: Buffer): Promise<void> {
  const handle = await open(path, 'wx')
  try {
    await handle.writeFile(content)
    await handle.sync()
  } finally {
    await handle.close()
  }
}

export async function moveToArchive(source: string, target: string, matches = sameContent): Promise<number> {
  const copies = (await readdir(source, { recursive: true, withFileTypes: true }))
    .filter((entry) => entry.isFile())
    .map((file) => {
      const from = join(file.parentPath, file.name)
      const zipped = file.name.endsWith('.gz')
      return { from, zipped, name: relative(source, from) + (zipped ? '' : '.gz') }
    })
  const names = copies.map(({ name }) => name.toLowerCase())
  const clash = names.find((name, index) => names.indexOf(name) !== index)
  if (clash !== undefined) throw new Error(`two files in ${source} would both be archived as ${clash}, so nothing was copied`)
  if (await exists(target)) throw new Error(`${target} exists already, so ${source} stays where it is`)
  const partial = `${target}.partial-${randomUUID()}`
  try {
    for (const { from, zipped, name } of copies) {
      const to = join(partial, name)
      const content = await readFile(from)
      await mkdir(dirname(to), { recursive: true })
      await writeSynced(to, zipped ? content : await zip(content))
      if (!(await matches(content, await readFile(to), !zipped)))
        throw new Error(`the archived copy of ${from} doesn't match it, so ${source} stays where it is`)
    }
    await mkdir(dirname(target), { recursive: true })
    await rename(partial, target)
  } catch (error) {
    await rm(partial, { recursive: true, force: true })
    throw error
  }
  await rm(source, { recursive: true })
  return copies.length
}
