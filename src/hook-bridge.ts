#!/usr/bin/env node
/**
 * Minimal zero-dependency Antigravity Hook bridge:
 * reads hook JSON on stdin -> POSTs to local agents-theater-mcp /hook -> writes JSON on stdout.
 * Fails open to `{}` when the local theater server is offline so unrelated sessions are never blocked.
 */
const host = process.env.THEATER_MCP_HOST ?? '127.0.0.1'
const port = Number(process.env.THEATER_MCP_PORT ?? 38471)
const theaterId = process.env.THEATER_ID ?? 'default'

let raw = ''
for await (const chunk of process.stdin) {
  raw += chunk
}

try {
  const res = await fetch(`http://${host}:${port}/hook?theater=${encodeURIComponent(theaterId)}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: raw.trim() === '' ? '{}' : raw,
    signal: AbortSignal.timeout(5000),
  })
  if (!res.ok) {
    process.stdout.write('{}')
    process.exit(0)
  }
  const text = await res.text()
  process.stdout.write(text.trim() === '' ? '{}' : text)
} catch {
  process.stdout.write('{}')
}
