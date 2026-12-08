import type {
  ActorRuntimeStatus,
  RuntimeEvent,
  TheaterEvent,
  TheaterSummary,
} from '../../src/core/types.js'
import { foldTheaterEvents } from './model.js'
import { renderCastRail, renderDiagnosticsBanner, renderStageFeed, type UiViewState } from './render.js'
import { createMonitorTransport, type ConnectionMode } from './transport.js'

const theaterSelect = document.getElementById('theater-select') as HTMLSelectElement
const connPill = document.getElementById('conn-pill') as HTMLSpanElement
const spawnLockPill = document.getElementById('spawn-lock-pill') as HTMLSpanElement
const pushCountPill = document.getElementById('push-count-pill') as HTMLSpanElement
const thinkToggle = document.getElementById('toggle-think') as HTMLInputElement
const sysToggle = document.getElementById('toggle-system') as HTMLInputElement
const castRail = document.getElementById('cast-rail') as HTMLElement
const diagBanner = document.getElementById('diag-banner') as HTMLElement
const stageFeed = document.getElementById('stage-feed') as HTMLElement
const replaySlider = document.getElementById('replay-slider') as HTMLInputElement
const replayLabel = document.getElementById('replay-label') as HTMLSpanElement
const liveBtn = document.getElementById('btn-live') as HTMLButtonElement

let events: TheaterEvent[] = []
let runtimeStatuses: Record<string, ActorRuntimeStatus> = {}
let runtimeEvents: RuntimeEvent[] = []
let theaters: TheaterSummary[] = []
const requestedTheaterId = new URLSearchParams(window.location.search).get('theater')?.trim() || undefined
let theaterId = requestedTheaterId ?? 'default'
let connectionMode: ConnectionMode = 'connecting'
let connectionDetail: string | undefined
let povActor: string | null = null
let showThink = true
let showSystem = false
let isLive = true
let cursor = 0
const expandedInboxes = new Set<string>()
const expandedJsonIds = new Set<string>()

function syncSliderFallbackProgress(): void {
  const max = Number(replaySlider.max) || 0
  const val = Number(replaySlider.value) || 0
  const pct = max === 0 ? 100 : Math.round((val / max) * 100)
  replaySlider.style.setProperty('--progress', `${pct}%`)
}

function updateTheaterOptions(): void {
  const fallbackItem: TheaterSummary = {
    id: theaterId,
    title: null,
    actorCount: 0,
    eventCount: events.length,
    updatedAt: null,
  }
  const list = theaters.length > 0 ? theaters : [fallbackItem]
  const hasCurrent = list.some(t => t.id === theaterId)
  const merged = hasCurrent ? list : [fallbackItem, ...list]

  theaterSelect.replaceChildren()
  for (const item of merged) {
    const opt = document.createElement('option')
    opt.value = item.id
    opt.textContent = item.title
      ? `${item.title} · ${item.id} (${item.eventCount})`
      : `${item.id} (${item.eventCount})`
    if (item.id === theaterId) opt.selected = true
    theaterSelect.append(opt)
  }
}

function renderAll(): void {
  if (isLive) {
    cursor = events.length
  } else if (cursor > events.length) {
    cursor = events.length
  }

  const folded = foldTheaterEvents(events, cursor, runtimeStatuses, runtimeEvents, isLive)

  // Connection badge
  const modeLabels: Record<ConnectionMode, string> = {
    sse: 'LIVE · SSE',
    'mcp-poll': 'LIVE · MCP',
    connecting: '连接中...',
    offline: '离线重连中',
  }
  connPill.textContent = isLive ? modeLabels[connectionMode] : '回放模式'
  connPill.className = `status-pill is-${isLive ? connectionMode : 'replay'}`
  if (connectionDetail) connPill.title = connectionDetail

  // Pending spawn single-slot lock indicator
  if (folded.pendingSpawn) {
    spawnLockPill.hidden = false
    spawnLockPill.textContent = `待认领槽位: ${folded.pendingSpawn}`
  } else {
    spawnLockPill.hidden = true
  }

  // Pending director push indicator
  if (folded.pendingDirectorPushes > 0) {
    pushCountPill.hidden = false
    pushCountPill.textContent = `待推 Director: ${folded.pendingDirectorPushes}`
  } else {
    pushCountPill.hidden = true
  }

  const uiState: UiViewState = {
    theaterId,
    theaters,
    connectionMode,
    ...(connectionDetail !== undefined ? { connectionDetail } : {}),
    povActor,
    showThink,
    showSystem,
    isLive,
    cursor,
    expandedInboxes,
    expandedJsonIds,
  }

  const actions = {
    onSelectPov(actor: string | null) {
      povActor = actor
      renderAll()
    },
    onToggleInbox(actor: string) {
      if (expandedInboxes.has(actor)) expandedInboxes.delete(actor)
      else expandedInboxes.add(actor)
      renderAll()
    },
    onToggleJson(itemId: string) {
      if (expandedJsonIds.has(itemId)) expandedJsonIds.delete(itemId)
      else expandedJsonIds.add(itemId)
      renderAll()
    },
  }

  renderCastRail(castRail, folded, uiState, actions)
  renderDiagnosticsBanner(diagBanner, folded.diagnostics)
  renderStageFeed(stageFeed, folded, uiState, actions)

  replaySlider.max = String(events.length)
  replaySlider.value = String(cursor)
  replayLabel.textContent = `事件 ${cursor} / ${events.length}`
  liveBtn.disabled = isLive
  syncSliderFallbackProgress()
}

const transport = createMonitorTransport({
  onSnapshot(payload) {
    theaterId = payload.theaterId
    events = [...payload.events]
    runtimeStatuses = { ...payload.runtime.actorStatuses }
    runtimeEvents = [...payload.runtime.recentEvents]
    if (payload.theaters.length > 0) {
      theaters = [...payload.theaters]
    }
    if (isLive) cursor = events.length
    updateTheaterOptions()
    renderAll()
  },
  onTheaterEvent(event) {
    events.push(event)
    if (isLive) cursor = events.length
    renderAll()
  },
  onRuntimeEvent(event) {
    if (event.type === 'actor_status') {
      runtimeStatuses = { ...runtimeStatuses, [event.actor]: event.status }
    }
    runtimeEvents = [...runtimeEvents.slice(-99), event]
    renderAll()
  },
  onTheatersList(list) {
    theaters = [...list]
    if (!requestedTheaterId && events.length === 0 && list.length > 0 && !list.some(t => t.id === theaterId)) {
      const first = list[0]
      if (first) {
        theaterId = first.id
        updateTheaterOptions()
        void transport.selectTheater(first.id)
        return
      }
    }
    updateTheaterOptions()
  },
  onConnectionChange(mode, detail) {
    connectionMode = mode
    connectionDetail = detail
    renderAll()
  },
})

theaterSelect.addEventListener('change', () => {
  const next = theaterSelect.value
  if (!next || next === theaterId) return
  povActor = null
  isLive = true
  expandedInboxes.clear()
  expandedJsonIds.clear()
  void transport.selectTheater(next)
})

thinkToggle.addEventListener('change', () => {
  showThink = thinkToggle.checked
  renderAll()
})

sysToggle.addEventListener('change', () => {
  showSystem = sysToggle.checked
  renderAll()
})

replaySlider.addEventListener('input', () => {
  const next = Number(replaySlider.value)
  cursor = next
  isLive = next >= events.length
  renderAll()
})

liveBtn.addEventListener('click', () => {
  isLive = true
  cursor = events.length
  renderAll()
})

theaterSelect.addEventListener('focus', () => {
  void transport.refreshTheaters()
})

updateTheaterOptions()
renderAll()
void transport.start(requestedTheaterId)
