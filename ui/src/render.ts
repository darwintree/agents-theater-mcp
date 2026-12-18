import type { RuntimeEvent, TheaterSummary } from '../../src/core/types.js'
import {
  filterStageItemsForView,
  type ActorView,
  type FoldedTheaterView,
  type StageItem,
} from './model.js'
import type { ConnectionMode } from './transport.js'

export interface UiViewState {
  readonly theaterId: string
  readonly theaters: readonly TheaterSummary[]
  readonly connectionMode: ConnectionMode
  readonly connectionDetail?: string
  readonly povActor: string | null
  readonly showThink: boolean
  readonly showSystem: boolean
  readonly isLive: boolean
  readonly cursor: number
  readonly expandedInboxes: ReadonlySet<string>
  readonly expandedJsonIds: ReadonlySet<string>
}

export interface RenderActions {
  onSelectPov(actor: string | null): void
  onToggleInbox(actor: string): void
  onToggleJson(itemId: string): void
}

const ACTOR_COLORS = [
  '#2563eb', // cobalt
  '#0d9488', // teal
  '#d97706', // amber
  '#db2777', // rose
  '#7c3aed', // violet
  '#059669', // emerald
  '#ea580c', // orange
  '#4f46e5', // indigo
]

export function colorForActor(actor: string): string {
  let hash = 0
  for (let i = 0; i < actor.length; i += 1) {
    hash = ((hash << 5) - hash + actor.charCodeAt(i)) | 0
  }
  return ACTOR_COLORS[Math.abs(hash) % ACTOR_COLORS.length] ?? '#2563eb'
}

function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  text?: string,
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag)
  if (className) node.className = className
  if (text !== undefined) node.textContent = text
  return node
}

function formatTime(iso: string): string {
  try {
    const d = new Date(iso)
    return d.toLocaleTimeString([], { hour12: false, hour: '2-digit', minute: '2-digit', second: '2-digit' })
  } catch {
    return iso
  }
}

export function renderCastRail(
  container: HTMLElement,
  view: FoldedTheaterView,
  ui: UiViewState,
  actions: RenderActions,
): void {
  container.replaceChildren()

  const allBtn = el('button', `cast-all-btn${ui.povActor === null ? ' is-selected' : ''}`)
  allBtn.type = 'button'
  allBtn.append(
    el('span', 'cast-all-title', '上帝视角 · 全员'),
    el('span', 'cast-all-meta', `${view.actors.length} 角色 · ${view.appliedEvents} 事件`),
  )
  allBtn.addEventListener('click', () => actions.onSelectPov(null))
  container.append(allBtn)

  if (view.actors.length === 0) {
    container.append(el('div', 'empty-hint', '等待 Director 登记角色...'))
    return
  }

  for (const actor of view.actors) {
    container.append(renderActorCard(actor, ui, actions))
  }
}

function renderActorCard(actor: ActorView, ui: UiViewState, actions: RenderActions): HTMLElement {
  const isSelected = ui.povActor === actor.id
  const card = el('article', `actor-card${isSelected ? ' is-selected' : ''}${actor.status === 'active' ? ' is-active' : ''}`)
  card.style.setProperty('--actor-color', colorForActor(actor.id))

  const head = el('button', 'actor-head')
  head.type = 'button'
  head.title = isSelected ? '点击返回上帝视角' : `点击切换至 ${actor.id} 单角色 POV 视角`

  const dot = el('span', `actor-dot${actor.status === 'active' ? ' is-pulsing' : ''}`)
  const nameWrap = el('div', 'actor-name-wrap')
  nameWrap.append(
    el('span', 'actor-name', actor.id),
    el('span', 'actor-sub', actor.conversationId ? `t${actor.nextTurn} · 已绑定` : `t${actor.nextTurn} · 待认领`),
  )

  const badge = el('span', `actor-status-pill${actor.status === 'active' ? ' is-live' : ''}`, actor.status === 'active' ? '行动中' : '空闲')
  head.append(dot, nameWrap, badge)
  head.addEventListener('click', () => actions.onSelectPov(isSelected ? null : actor.id))
  card.append(head)

  const footer = el('div', 'actor-footer')
  const inboxBtn = el('button', `inbox-toggle${actor.inbox.length > 0 ? ' has-items' : ''}`, `待收 inbox (${actor.inbox.length})`)
  inboxBtn.type = 'button'
  inboxBtn.disabled = actor.inbox.length === 0
  inboxBtn.addEventListener('click', e => {
    e.stopPropagation()
    actions.onToggleInbox(actor.id)
  })
  footer.append(inboxBtn, el('span', 'actor-entries', `${actor.entryCount} 条产出`))
  card.append(footer)

  if (actor.inbox.length > 0 && ui.expandedInboxes.has(actor.id)) {
    const drawer = el('div', 'inbox-drawer')
    for (const msg of actor.inbox) {
      drawer.append(el('div', 'inbox-item', msg))
    }
    card.append(drawer)
  }

  return card
}

export function renderDiagnosticsBanner(container: HTMLElement, diagnostics: readonly RuntimeEvent[]): void {
  container.replaceChildren()
  if (diagnostics.length === 0) {
    container.hidden = true
    return
  }
  container.hidden = false
  const recent = diagnostics.slice(-4).reverse()
  for (const diag of recent) {
    if (diag.type === 'actor_status') continue
    const row = el('div', 'diag-row')
    const label = diag.type === 'tool_error' ? '工具报错' : '权限拦截'
    const text = diag.type === 'tool_error'
      ? `${diag.actor} · ${diag.tool}: ${diag.error}`
      : `${diag.actor} · ${diag.tool}: ${diag.reason}`
    row.append(
      el('span', 'diag-badge', label),
      el('span', 'diag-text', text),
      el('span', 'diag-time', formatTime(diag.ts)),
    )
    container.append(row)
  }
}

export function renderStageFeed(
  container: HTMLElement,
  view: FoldedTheaterView,
  ui: UiViewState,
  actions: RenderActions,
): void {
  const wasNearBottom = container.scrollHeight - container.scrollTop - container.clientHeight < 96
  container.replaceChildren()

  if (ui.povActor !== null) {
    const povBar = el('div', 'pov-banner')
    povBar.style.setProperty('--actor-color', colorForActor(ui.povActor))
    povBar.append(
      el('span', 'pov-dot'),
      el('span', 'pov-label', `单角色 POV 隔离视角：${ui.povActor}（仅展示其收到的世界/转发信息与自身产出）`),
    )
    const exitBtn = el('button', 'btn-ghost', '返回上帝视角')
    exitBtn.type = 'button'
    exitBtn.addEventListener('click', () => actions.onSelectPov(null))
    povBar.append(exitBtn)
    container.append(povBar)
  }

  const visible = filterStageItemsForView(view.stageItems, {
    povActor: ui.povActor,
    showThink: ui.showThink,
    showSystem: ui.showSystem,
  })

  if (visible.length === 0) {
    const empty = el('div', 'stage-empty')
    empty.append(
      el('p', 'stage-empty-title', view.totalEvents === 0 ? '舞台尚无事件' : '当前过滤条件下没有可展示的条目'),
      el('p', 'stage-empty-sub', view.totalEvents === 0
        ? '在 theater-director 中启动角色并投递开场描写后，这里将实时呈现整场演出。'
        : '可尝试开启「显示内心 think」、切换回「上帝视角」或拖动下方回放时间轴。'),
    )
    container.append(empty)
    return
  }

  for (const item of visible) {
    container.append(renderStageCard(item, ui, actions))
  }

  if (ui.isLive && wasNearBottom) {
    container.scrollTop = container.scrollHeight
  }
}

function renderStageCard(item: StageItem, ui: UiViewState, actions: RenderActions): HTMLElement {
  const expanded = ui.expandedJsonIds.has(item.id)

  if (item.kind === 'system') {
    const card = el('div', 'stage-card stage-system')
    const meta = el('div', 'card-meta')
    meta.append(
      el('span', 'pill pill-sys', 'SYSTEM'),
      el('span', 'card-sys-text', item.message),
      el('span', 'card-time', formatTime(item.ts)),
      makeJsonButton(item.id, expanded, actions),
    )
    card.append(meta)
    if (expanded) card.append(renderRawJson({ event: item.rawEvent }))
    return card
  }

  if (item.kind === 'delivery') {
    const kindLabel = item.deliveryKind === 'world'
      ? '世界描写'
      : item.deliveryKind === 'perception'
        ? '感知 / 回忆'
        : '监督警告'
    const card = el('article', `stage-card stage-delivery is-${item.deliveryKind}`)
    const header = el('div', 'card-meta')
    header.append(
      el('span', `pill pill-${item.deliveryKind}`, kindLabel),
      renderAudiencePills('投递至', item.to),
      el('span', 'card-time', formatTime(item.ts)),
      makeJsonButton(item.id, expanded, actions),
    )
    card.append(header, el('div', 'card-body', item.content))
    if (expanded) card.append(renderRawJson({ event: item.rawEvent }))
    return card
  }

  // Output item (think / speak / act / perceive / recall / text)
  const card = el('article', `stage-card stage-output is-${item.outputKind}`)
  card.style.setProperty('--actor-color', colorForActor(item.actor))

  const header = el('div', 'card-meta')
  const actorTag = el('span', 'actor-chip', item.actor)
  const typeLabelMap: Record<typeof item.outputKind, string> = {
    think: '内心 think',
    speak: '台词 speak',
    act: '行动 act',
    perceive: '观察 perceive',
    recall: '回忆 recall',
    text: '脱轨纯文本',
  }
  header.append(
    actorTag,
    el('span', `pill pill-out-${item.outputKind}`, typeLabelMap[item.outputKind]),
  )
  if (item.target) {
    header.append(el('span', 'target-chip', `→ ${item.target}`))
  }
  header.append(
    el('code', 'ref-code', item.ref),
    el('span', 'card-time', formatTime(item.ts)),
    makeJsonButton(item.id, expanded, actions),
  )

  const body = el('div', `card-body${item.outputKind === 'think' ? ' is-thought' : ''}`, item.content)
  card.append(header, body)

  if (item.outputKind === 'think') {
    const foot = el('div', 'card-foot')
    foot.append(el('span', 'visibility-note is-private', '私密内心 · 仅 Director 可见（系统禁止转发）'))
    card.append(foot)
  } else if (item.outputKind === 'recall') {
    const foot = el('div', 'card-foot')
    foot.append(el('span', 'visibility-note is-private', '私密回忆 · 仅 Director 可见（系统禁止转发）'))
    card.append(foot)
  } else if (item.outputKind === 'perceive') {
    const foot = el('div', 'card-foot')
    foot.append(el('span', 'visibility-note is-private', '主动观察 · 禁止原样转发（导演可酌情投递外在表现）'))
    card.append(foot)
  } else {
    const foot = el('div', 'card-foot')
    if (item.forwardedTo.length > 0) {
      foot.append(renderAudiencePills('已转发给', item.forwardedTo))
    } else {
      foot.append(el('span', 'visibility-note', '未通过 theater_forward 原样转发'))
    }
    card.append(foot)
  }

  if (expanded) {
    card.append(renderRawJson({
      event: item.rawEvent,
      ...(item.forwardEvents.length > 0 ? { forwardedEvents: item.forwardEvents } : {}),
    }))
  }

  return card
}

function renderAudiencePills(prefix: string, actors: readonly string[]): HTMLElement {
  const wrap = el('span', 'audience-wrap')
  wrap.append(el('span', 'audience-prefix', prefix))
  for (const a of actors) {
    const pill = el('span', 'audience-pill', a)
    pill.style.setProperty('--actor-color', colorForActor(a))
    wrap.append(pill)
  }
  return wrap
}

function makeJsonButton(id: string, expanded: boolean, actions: RenderActions): HTMLButtonElement {
  const btn = el('button', `json-btn${expanded ? ' is-open' : ''}`, expanded ? '收起 JSON' : 'JSON')
  btn.type = 'button'
  btn.addEventListener('click', () => actions.onToggleJson(id))
  return btn
}

function renderRawJson(payload: unknown): HTMLElement {
  return el('pre', 'raw-json', JSON.stringify(payload, null, 2))
}
