import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps/app-with-deps'
import type {
  RuntimeEvent,
  TheaterEvent,
  TheaterRuntimeSnapshot,
  TheaterSummary,
} from '../../src/core/types.js'

export type ConnectionMode = 'sse' | 'mcp-poll' | 'connecting' | 'offline'

export interface InitialSnapshotPayload {
  readonly theaterId: string
  readonly theaters: readonly TheaterSummary[]
  readonly events: readonly TheaterEvent[]
  readonly totalEvents?: number
  readonly startIndex?: number
  readonly runtime: TheaterRuntimeSnapshot
  readonly serverOrigin?: string
}

export interface TransportCallbacks {
  onSnapshot(payload: InitialSnapshotPayload): void
  onTheaterEvent(event: TheaterEvent): void
  onRuntimeEvent(event: RuntimeEvent): void
  onTheatersList(theaters: readonly TheaterSummary[]): void
  onConnectionChange(mode: ConnectionMode, detail?: string): void
}

export interface MonitorTransport {
  readonly isMcpApp: boolean
  start(initialTheaterId?: string): Promise<void>
  selectTheater(theaterId: string): Promise<void>
  refreshTheaters(): Promise<void>
  dispose(): void
}

function parseSnapshot(raw: unknown): InitialSnapshotPayload | null {
  if (typeof raw !== 'object' || raw === null) return null
  const obj = raw as Record<string, unknown>
  if (typeof obj.theaterId !== 'string' || !Array.isArray(obj.events)) return null
  const runtime = (typeof obj.runtime === 'object' && obj.runtime !== null
    ? obj.runtime
    : { actorStatuses: {}, recentEvents: [] }) as TheaterRuntimeSnapshot
  return {
    theaterId: obj.theaterId,
    theaters: Array.isArray(obj.theaters) ? (obj.theaters as TheaterSummary[]) : [],
    events: obj.events as TheaterEvent[],
    ...(typeof obj.totalEvents === 'number' ? { totalEvents: obj.totalEvents } : {}),
    ...(typeof obj.startIndex === 'number' ? { startIndex: obj.startIndex } : {}),
    runtime,
    ...(typeof obj.serverOrigin === 'string' ? { serverOrigin: obj.serverOrigin } : {}),
  }
}

export function createMonitorTransport(callbacks: TransportCallbacks): MonitorTransport {
  const isMcpApp = typeof window !== 'undefined' && window.parent !== window
  let activeTheaterId = 'default'
  let serverOrigin = isMcpApp ? '' : window.location.origin
  let eventSource: EventSource | null = null
  let pollTimer: number | null = null
  let app: App | null = null
  let knownEventCount = 0

  const closeStream = (): void => {
    if (eventSource !== null) {
      eventSource.close()
      eventSource = null
    }
    if (pollTimer !== null) {
      window.clearInterval(pollTimer)
      pollTimer = null
    }
  }

  const openSse = (theaterId: string, origin: string): boolean => {
    if (!origin) return false
    closeStream()
    callbacks.onConnectionChange('connecting')
    try {
      const es = new EventSource(`${origin}/api/theaters/${encodeURIComponent(theaterId)}/stream`)
      eventSource = es

      es.addEventListener('snapshot', e => {
        const parsed = parseSnapshot(JSON.parse((e as MessageEvent<string>).data))
        if (parsed) {
          knownEventCount = parsed.events.length
          callbacks.onSnapshot(parsed)
          callbacks.onConnectionChange('sse')
        }
      })

      es.addEventListener('theater_event', e => {
        const ev = JSON.parse((e as MessageEvent<string>).data) as TheaterEvent
        knownEventCount += 1
        callbacks.onTheaterEvent(ev)
      })

      es.addEventListener('runtime_event', e => {
        const ev = JSON.parse((e as MessageEvent<string>).data) as RuntimeEvent
        callbacks.onRuntimeEvent(ev)
      })

      es.addEventListener('theaters_updated', e => {
        const data = JSON.parse((e as MessageEvent<string>).data) as { theaters?: TheaterSummary[] }
        if (Array.isArray(data.theaters)) {
          callbacks.onTheatersList(data.theaters)
        }
      })

      es.onerror = () => {
        if (isMcpApp && app !== null) {
          // Gracefully degrade to app-only MCP tool polling if SSE is blocked by CSP or network.
          es.close()
          eventSource = null
          startMcpPolling(theaterId)
        } else {
          callbacks.onConnectionChange('offline', 'SSE reconnecting...')
        }
      }
      return true
    } catch {
      return false
    }
  }

  const fetchViaMcpTool = async (theaterId: string | undefined, afterIndex: number): Promise<InitialSnapshotPayload | null> => {
    if (app === null) return null
    try {
      const res = await app.callServerTool({
        name: 'theater_app_snapshot',
        arguments: {
          ...(theaterId ? { theaterId } : {}),
          afterIndex,
        },
      })
      if (res.isError) return null
      const structured = parseSnapshot(res.structuredContent)
      if (structured) return structured
      const firstText = res.content?.find(c => c.type === 'text')
      if (firstText && 'text' in firstText && typeof firstText.text === 'string') {
        return parseSnapshot(JSON.parse(firstText.text))
      }
      return null
    } catch {
      return null
    }
  }

  const startMcpPolling = (theaterId: string): void => {
    closeStream()
    callbacks.onConnectionChange('mcp-poll')
    const tick = async (): Promise<void> => {
      const delta = await fetchViaMcpTool(theaterId, knownEventCount)
      if (!delta) return
      callbacks.onTheatersList(delta.theaters)
      if (delta.startIndex === 0 && knownEventCount === 0) {
        knownEventCount = delta.events.length
        callbacks.onSnapshot(delta)
      } else if (delta.events.length > 0) {
        for (const ev of delta.events) {
          knownEventCount += 1
          callbacks.onTheaterEvent(ev)
        }
      }
    }
    void tick()
    pollTimer = window.setInterval(() => {
      void tick()
    }, 1500)
  }

  const fetchTheatersHttp = async (): Promise<{ activeTheaterId?: string; theaters: TheaterSummary[] } | null> => {
    if (!serverOrigin) return null
    try {
      const res = await fetch(`${serverOrigin}/api/theaters`)
      if (res.ok) {
        const data = (await res.json()) as { activeTheaterId?: string; theaters?: TheaterSummary[] }
        if (Array.isArray(data.theaters)) {
          callbacks.onTheatersList(data.theaters)
          return {
            ...(typeof data.activeTheaterId === 'string' ? { activeTheaterId: data.activeTheaterId } : {}),
            theaters: data.theaters,
          }
        }
      }
    } catch {
      // fallback below
    }
    return null
  }

  const refreshTheaters = async (): Promise<void> => {
    const httpList = await fetchTheatersHttp()
    if (httpList !== null) return
    if (isMcpApp && app !== null) {
      const snap = await fetchViaMcpTool(activeTheaterId, knownEventCount)
      if (snap) callbacks.onTheatersList(snap.theaters)
    }
  }

  const selectTheater = async (theaterId: string): Promise<void> => {
    activeTheaterId = theaterId
    knownEventCount = 0
    if (serverOrigin && openSse(theaterId, serverOrigin)) {
      return
    }
    if (isMcpApp && app !== null) {
      const full = await fetchViaMcpTool(theaterId, 0)
      if (full) {
        knownEventCount = full.events.length
        callbacks.onSnapshot(full)
      }
      startMcpPolling(theaterId)
    }
  }

  const start = async (initialTheaterId?: string): Promise<void> => {
    if (initialTheaterId) activeTheaterId = initialTheaterId

    if (!isMcpApp) {
      const listed = await fetchTheatersHttp()
      if (!initialTheaterId && listed !== null) {
        const preferred = listed.theaters[0]?.id ?? listed.activeTheaterId
        if (preferred) activeTheaterId = preferred
      }
      await selectTheater(activeTheaterId)
      return
    }

    const mcpApp = new App({ name: 'Agents Theater Monitor', version: '0.1.0' }, {})
    app = mcpApp

    // Register handlers BEFORE connect() so no host notification is missed.
    mcpApp.onhostcontextchanged = ctx => {
      if (ctx.theme) applyDocumentTheme(ctx.theme)
      if (ctx.styles?.variables) applyHostStyleVariables(ctx.styles.variables)
    }

    mcpApp.ontoolinput = ({ arguments: args }) => {
      if (args && typeof args.theaterId === 'string' && args.theaterId.trim() !== '') {
        activeTheaterId = args.theaterId.trim()
      }
    }

    mcpApp.ontoolresult = result => {
      const parsed = parseSnapshot(result.structuredContent)
      if (!parsed) return
      activeTheaterId = parsed.theaterId
      if (parsed.serverOrigin) serverOrigin = parsed.serverOrigin

      if ((parsed.startIndex ?? 0) === 0) {
        knownEventCount = parsed.events.length
        callbacks.onSnapshot(parsed)
      }
      // Upgrade to full history + live SSE (or MCP tool polling fallback)
      void selectTheater(activeTheaterId)
    }

    await mcpApp.connect()
    const hostCtx = mcpApp.getHostContext()
    if (hostCtx?.theme) applyDocumentTheme(hostCtx.theme)
    if (hostCtx?.styles?.variables) applyHostStyleVariables(hostCtx.styles.variables)

    // If opened directly before a tool result arrives, bootstrap via app-only tool.
    const bootstrap = await fetchViaMcpTool(initialTheaterId, 0)
    if (bootstrap) {
      activeTheaterId = bootstrap.theaterId
      if (bootstrap.serverOrigin) serverOrigin = bootstrap.serverOrigin
      knownEventCount = bootstrap.events.length
      callbacks.onSnapshot(bootstrap)
      if (!openSse(activeTheaterId, serverOrigin)) {
        startMcpPolling(activeTheaterId)
      }
    } else {
      startMcpPolling(activeTheaterId)
    }
  }

  return {
    isMcpApp,
    start,
    selectTheater,
    refreshTheaters,
    dispose: closeStream,
  }
}
