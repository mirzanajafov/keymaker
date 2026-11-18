import { createHash } from 'node:crypto'
import { mkdir, readdir, readFile, rm, statfs, writeFile } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'
import { promisify } from 'node:util'
import { gunzip, gzip } from 'node:zlib'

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

export async function moveToArchive(source: string, target: string): Promise<number> {
  const files = (await readdir(source, { recursive: true, withFileTypes: true })).filter((entry) => entry.isFile())
  for (const file of files) {
    const from = join(file.parentPath, file.name)
    const zipped = file.name.endsWith('.gz')
    const to = join(target, relative(source, from) + (zipped ? '' : '.gz'))
    const content = await readFile(from)
    await mkdir(dirname(to), { recursive: true })
    await writeFile(to, zipped ? content : await zip(content))
    if (!(await sameContent(content, await readFile(to), !zipped))) {
      throw new Error(`the archived copy of ${from} at ${to} doesn't match it, so ${source} stays where it is`)
    }
  }
  await rm(source, { recursive: true })
  return files.length
}
