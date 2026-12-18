import http, { type IncomingMessage, type Server, type ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js'
import { TheaterRegistry } from './core/engine.js'
import { IDENTIFIER_PATTERN } from './core/types.js'
import { AntigravityHookAdapter, type AntigravityHookInput } from './hooks/antigravity.js'
import { createTheaterMcpServer, type McpRole } from './mcp/tools.js'
import { loadMonitorHtml } from './ui/load-monitor-html.js'

export interface TheaterServerOptions {
  readonly dataDir: string
  readonly host?: string
  readonly port?: number
  readonly castDirs?: readonly string[]
}

export interface TheaterServerHandle {
  readonly server: Server
  readonly registry: TheaterRegistry
  readonly hookAdapter: AntigravityHookAdapter
  start(): Promise<{ readonly host: string; readonly port: number }>
  stop(): Promise<void>
}

async function readJsonBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = []
  for await (const chunk of req) {
    chunks.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk)
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim()
  if (raw === '') return {}
  return JSON.parse(raw)
}

function sendJson(res: ServerResponse, statusCode: number, body: unknown, cors = false): void {
  const headers: Record<string, string> = { 'content-type': 'application/json; charset=utf-8' }
  if (cors) {
    headers['access-control-allow-origin'] = '*'
    headers['access-control-allow-methods'] = 'GET, OPTIONS'
    headers['access-control-allow-headers'] = 'content-type'
  }
  res.writeHead(statusCode, headers)
  res.end(JSON.stringify(body))
}

function writeSseEvent(res: ServerResponse, eventName: string, data: unknown): void {
  res.write(`event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`)
}

function parseRole(raw: string | null): McpRole | null {
  if (raw === 'director' || raw === 'character' || raw === 'all') return raw
  return null
}

export function createTheaterServer(options: TheaterServerOptions): TheaterServerHandle {
  const host = options.host ?? '127.0.0.1'
  const port = options.port ?? 38471
  const registry = new TheaterRegistry(options.dataDir)
  const hookAdapter = new AntigravityHookAdapter()
  const sseClients = new Set<ServerResponse>()

  const getOrigin = (): string => {
    const addr = server.address() as AddressInfo | null
    const actualPort = addr?.port ?? port
    return `http://${host}:${actualPort}`
  }

  const server = http.createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', `http://${host}:${port}`)
      const explicitTheaterId = url.searchParams.get('theater')?.trim() || undefined

      if (url.pathname.startsWith('/api/') && req.method === 'OPTIONS') {
        res.writeHead(204, {
          'access-control-allow-origin': '*',
          'access-control-allow-methods': 'GET, OPTIONS',
          'access-control-allow-headers': 'content-type',
        })
        res.end()
        return
      }

      if ((url.pathname === '/' || url.pathname === '/index.html') && req.method === 'GET') {
        res.writeHead(200, {
          'content-type': 'text/html; charset=utf-8',
          'cache-control': 'no-cache',
        })
        res.end(loadMonitorHtml())
        return
      }

      if (url.pathname === '/health' && req.method === 'GET') {
        const addr = server.address() as AddressInfo | null
        sendJson(res, 200, { ok: true, host, port: addr?.port ?? port, dataDir: options.dataDir })
        return
      }

      if (url.pathname === '/api/theaters' && req.method === 'GET') {
        sendJson(res, 200, {
          activeTheaterId: registry.getActiveTheaterId(),
          theaters: registry.listTheaters(),
        }, true)
        return
      }

      const apiMatch = /^\/api\/theaters\/([^/]+)\/(events|stream)$/.exec(url.pathname)
      if (apiMatch !== null && req.method === 'GET') {
        const targetId = decodeURIComponent(apiMatch[1] ?? '')
        const action = apiMatch[2]
        if (!IDENTIFIER_PATTERN.test(targetId)) {
          sendJson(res, 400, { error: `Invalid theaterId ${JSON.stringify(targetId)}` }, true)
          return
        }

        if (action === 'events') {
          const existing = registry.peek(targetId)
          if (existing === null) {
            if (targetId === 'default') {
              sendJson(res, 200, {
                theaterId: 'default',
                theaters: registry.listTheaters(),
                events: [],
                runtime: { actorStatuses: {}, recentEvents: [] },
              }, true)
              return
            }
            sendJson(res, 404, { error: `Theater ${JSON.stringify(targetId)} not found` }, true)
            return
          }
          sendJson(res, 200, {
            theaterId: existing.theaterId,
            theaters: registry.listTheaters(),
            events: existing.getEvents(),
            runtime: existing.getRuntimeSnapshot(),
          }, true)
          return
        }

        if (action === 'stream') {
          const targetEngine = registry.get(targetId)
          res.writeHead(200, {
            'content-type': 'text/event-stream; charset=utf-8',
            'cache-control': 'no-cache, no-transform',
            connection: 'keep-alive',
            'access-control-allow-origin': '*',
          })
          res.flushHeaders?.()

          writeSseEvent(res, 'snapshot', {
            theaterId: targetEngine.theaterId,
            theaters: registry.listTheaters(),
            events: targetEngine.getEvents(),
            runtime: targetEngine.getRuntimeSnapshot(),
          })

          const unsubEvents = targetEngine.subscribe(event => {
            writeSseEvent(res, 'theater_event', event)
          })
          const unsubRuntime = targetEngine.subscribeRuntime(event => {
            writeSseEvent(res, 'runtime_event', event)
          })
          const unsubTheaters = registry.subscribeTheatersChange(() => {
            writeSseEvent(res, 'theaters_updated', {
              activeTheaterId: registry.getActiveTheaterId(),
              theaters: registry.listTheaters(),
            })
          })
          const heartbeat = setInterval(() => {
            res.write(': ping\n\n')
          }, 20_000)

          sseClients.add(res)
          req.on('close', () => {
            clearInterval(heartbeat)
            unsubEvents()
            unsubRuntime()
            unsubTheaters()
            sseClients.delete(res)
          })
          return
        }
      }

      if (url.pathname === '/hook' && req.method === 'POST') {
        const payload = (await readJsonBody(req)) as AntigravityHookInput
        const out = hookAdapter.handleWithRegistry(registry, payload, explicitTheaterId)
        sendJson(res, 200, out)
        return
      }

      if (url.pathname === '/mcp') {
        if (req.method !== 'POST') {
          res.writeHead(405, {
            allow: 'POST',
            'content-type': 'application/json; charset=utf-8',
          })
          res.end(JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Method not allowed.' },
            id: null,
          }))
          return
        }
        const role = parseRole(url.searchParams.get('role'))
        if (role === null) {
          sendJson(res, 400, {
            error: 'Missing or invalid role query parameter; expected role=director or role=character',
          })
          return
        }
        const mcpServer = createTheaterMcpServer(role, {
          registry,
          ...(explicitTheaterId !== undefined ? { explicitUrlTheaterId: explicitTheaterId } : {}),
          serverOrigin: getOrigin(),
          loadMonitorHtml,
          ...(options.castDirs !== undefined ? { castDirs: options.castDirs } : {}),
        })
        const transport = new StreamableHTTPServerTransport({
          enableJsonResponse: true,
        })
        res.on('close', () => {
          void transport.close()
          void mcpServer.close()
        })
        await mcpServer.connect(transport)
        await transport.handleRequest(req, res)
        return
      }

      sendJson(res, 404, { error: 'Not found' })
    } catch (err) {
      if (!res.headersSent) {
        sendJson(res, 400, { error: err instanceof Error ? err.message : String(err) })
      }
    }
  })

  return {
    server,
    registry,
    hookAdapter,
    start(): Promise<{ readonly host: string; readonly port: number }> {
      return new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => {
          server.off('error', reject)
          const addr = server.address() as AddressInfo
          resolve({ host: addr.address, port: addr.port })
        })
      })
    },
    stop(): Promise<void> {
      return new Promise((resolve, reject) => {
        for (const client of sseClients) {
          client.end()
        }
        sseClients.clear()
        server.close(err => (err ? reject(err) : resolve()))
        server.closeAllConnections?.()
      })
    },
  }
}
