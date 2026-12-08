#!/usr/bin/env node
import path from 'node:path'
import { createTheaterServer } from './server.js'

function parseArgs(argv: readonly string[]): {
  readonly command: string
  readonly port: number
  readonly host: string
  readonly dataDir: string
} {
  const command = argv[0] ?? 'serve'
  let port = Number(process.env.THEATER_MCP_PORT ?? 38471)
  let host = process.env.THEATER_MCP_HOST ?? '127.0.0.1'
  let dataDir = process.env.THEATER_DATA_DIR ?? path.resolve(process.cwd(), '.theater')

  for (let i = 1; i < argv.length; i += 1) {
    const arg = argv[i]
    const next = argv[i + 1]
    if ((arg === '--port' || arg === '-p') && next !== undefined) {
      port = Number(next)
      i += 1
    } else if (arg === '--host' && next !== undefined) {
      host = next
      i += 1
    } else if (arg === '--data-dir' && next !== undefined) {
      dataDir = path.resolve(next)
      i += 1
    }
  }

  return { command, port, host, dataDir }
}

const parsed = parseArgs(process.argv.slice(2))

if (parsed.command !== 'serve') {
  console.error(`Usage: agents-theater-mcp serve [--port 38471] [--host 127.0.0.1] [--data-dir .theater]`)
  process.exit(1)
}

const handle = createTheaterServer({
  host: parsed.host,
  port: parsed.port,
  dataDir: parsed.dataDir,
})

const bound = await handle.start()
console.log(
  `agents-theater-mcp listening on http://${bound.host}:${bound.port}`
  + ` (monitor: http://${bound.host}:${bound.port}/, director: /mcp?role=director, character: /mcp?role=character, hook: /hook, dataDir: ${parsed.dataDir})`,
)

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.on(signal, async () => {
    await handle.stop()
    process.exit(0)
  })
}
