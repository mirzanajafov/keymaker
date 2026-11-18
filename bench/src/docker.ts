import { execFile } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)

export const repository = fileURLToPath(new URL('../..', import.meta.url))
export const composeFile = fileURLToPath(new URL('../docker-compose.lab.yml', import.meta.url))

export async function command(file: string, args: readonly string[], env: Record<string, string> = {}): Promise<string> {
  const { stdout } = await run(file, args, { cwd: repository, env: { ...process.env, ...env }, maxBuffer: 64 * 1024 * 1024 })
  return stdout
}

export const compose = (args: readonly string[], env: Record<string, string> = {}) => command('docker', ['compose', '-f', composeFile, ...args], env)

export const lines = (text: string) => text.split('\n').filter(Boolean)
