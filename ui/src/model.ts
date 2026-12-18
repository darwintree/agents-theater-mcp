import type {
  ActorRuntimeStatus,
  CharacterToolName,
  DeliveryKind,
  RuntimeEvent,
  TheaterEvent,
} from '../../src/core/types.js'

export interface ActorView {
  readonly id: string
  readonly persona: string
  readonly conversationId: string | null
  readonly allowedTools: readonly string[]
  readonly nextTurn: number
  readonly inbox: readonly string[]
  readonly status: ActorRuntimeStatus
  readonly lastActiveAt: string | null
  readonly entryCount: number
}

export type StageItem =
  | {
      readonly id: string
      readonly eventIndex: number
      readonly ts: string
      readonly kind: 'delivery'
      readonly deliveryKind: DeliveryKind
      readonly to: readonly string[]
      readonly content: string
      readonly rawEvent: TheaterEvent
    }
  | {
      readonly id: string
      readonly eventIndex: number
      readonly ts: string
      readonly kind: 'output'
      readonly ref: string
      readonly actor: string
      readonly turn: number
      readonly outputKind: CharacterToolName | 'text'
      readonly target?: string
      readonly content: string
      readonly forwardedTo: readonly string[]
      readonly forwardEvents: readonly TheaterEvent[]
      readonly rawEvent: TheaterEvent
    }
  | {
      readonly id: string
      readonly eventIndex: number
      readonly ts: string
      readonly kind: 'system'
      readonly actor?: string
      readonly message: string
      readonly rawEvent: TheaterEvent
    }

export interface FoldedTheaterView {
  readonly directorConvId: string | null
  readonly pendingSpawn: string | null
  readonly pendingDirectorPushes: number
  readonly actors: readonly ActorView[]
  readonly actorMap: Readonly<Record<string, ActorView>>
  readonly stageItems: readonly StageItem[]
  readonly diagnostics: readonly RuntimeEvent[]
  readonly appliedEvents: number
  readonly totalEvents: number
}

interface MutableActor {
  id: string
  persona: string
  conversationId: string | null
  allowedTools: string[]
  nextTurn: number
  inbox: string[]
  status: ActorRuntimeStatus
  lastActiveAt: string | null
  entryCount: number
}

interface MutableOutputItem {
  readonly id: string
  readonly eventIndex: number
  readonly ts: string
  readonly kind: 'output'
  readonly ref: string
  readonly actor: string
  readonly turn: number
  readonly outputKind: CharacterToolName | 'text'
  readonly target?: string
  readonly content: string
  readonly forwardedTo: string[]
  readonly forwardEvents: TheaterEvent[]
  readonly rawEvent: TheaterEvent
}

function extractOutputText(tool: string, args: Readonly<Record<string, unknown>>): { content: string; target?: string } {
  if (tool === 'think' && typeof args.thought === 'string') {
    return { content: args.thought }
  }
  const target = typeof args.target === 'string' && args.target.trim() !== '' ? args.target.trim() : undefined
  if (typeof args.content === 'string') {
    return target === undefined ? { content: args.content } : { content: args.content, target }
  }
  return { content: JSON.stringify(args) }
}

/**
 * Pure event-sourced reducer shared by live mode and time-travel replay.
 * Folding `events.slice(0, upToIndex)` deterministically reconstructs actors, inboxes, and stage cards.
 */
export function foldTheaterEvents(
  events: readonly TheaterEvent[],
  upToIndex: number,
  runtimeStatuses: Readonly<Record<string, ActorRuntimeStatus>>,
  runtimeEvents: readonly RuntimeEvent[],
  isLive: boolean,
): FoldedTheaterView {
  const limit = Math.max(0, Math.min(events.length, upToIndex))
  let directorConvId: string | null = null
  let pendingSpawn: string | null = null
  let pendingDirectorPushes = 0

  const actors = new Map<string, MutableActor>()
  const actorOrder: string[] = []
  const stageItems: StageItem[] = []
  const outputByRef = new Map<string, MutableOutputItem>()

  const ensureActor = (id: string): MutableActor => {
    let existing = actors.get(id)
    if (!existing) {
      existing = {
        id,
        persona: '',
        conversationId: null,
        allowedTools: ['think', 'speak', 'act', 'perceive', 'recall'],
        nextTurn: 1,
        inbox: [],
        status: isLive ? (runtimeStatuses[id] ?? 'idle') : 'idle',
        lastActiveAt: null,
        entryCount: 0,
      }
      actors.set(id, existing)
      actorOrder.push(id)
    }
    return existing
  }

  for (let i = 0; i < limit; i += 1) {
    const ev = events[i]
    if (!ev) continue
    switch (ev.type) {
      case 'theater_created': {
        stageItems.push({
          id: `ev-${i}`,
          eventIndex: i,
          ts: ev.ts,
          kind: 'system',
          message: ev.title ? `创建剧场：${ev.title}` : '创建剧场',
          rawEvent: ev,
        })
        break
      }
      case 'director_bound': {
        directorConvId = ev.conversationId
        break
      }
      case 'spawn_queued': {
        pendingSpawn = ev.actor
        const actor = ensureActor(ev.actor)
        actor.persona = ev.persona
        actor.allowedTools = [...ev.allowedTools]
        actor.lastActiveAt = ev.ts
        stageItems.push({
          id: `ev-${i}`,
          eventIndex: i,
          ts: ev.ts,
          kind: 'system',
          actor: ev.actor,
          message: `登记角色 ${ev.actor}${ev.persona ? '（含本场设定）' : '（预置角色）'}`,
          rawEvent: ev,
        })
        break
      }
      case 'spawn_cancelled': {
        if (pendingSpawn === ev.actor) {
          pendingSpawn = null
        }
        stageItems.push({
          id: `ev-${i}`,
          eventIndex: i,
          ts: ev.ts,
          kind: 'system',
          actor: ev.actor,
          message: `取消未认领角色槽位 ${ev.actor}（${ev.reason}）`,
          rawEvent: ev,
        })
        break
      }
      case 'actor_bound': {
        if (ev.claimedPendingSpawn && pendingSpawn === ev.actor) {
          pendingSpawn = null
        }
        const actor = ensureActor(ev.actor)
        actor.conversationId = ev.conversationId
        actor.lastActiveAt = ev.ts
        break
      }
      case 'inbox_consumed': {
        const actor = ensureActor(ev.actor)
        actor.inbox.splice(0, ev.items.length)
        actor.lastActiveAt = ev.ts
        break
      }
      case 'tool_recorded': {
        const actor = ensureActor(ev.actor)
        actor.lastActiveAt = ev.ts
        actor.entryCount += 1
        const { content, target } = extractOutputText(ev.tool, ev.args)
        const item: MutableOutputItem = {
          id: `ev-${i}`,
          eventIndex: i,
          ts: ev.ts,
          kind: 'output',
          ref: ev.ref,
          actor: ev.actor,
          turn: ev.turn,
          outputKind: ev.tool,
          ...(target !== undefined ? { target } : {}),
          content,
          forwardedTo: [],
          forwardEvents: [],
          rawEvent: ev,
        }
        outputByRef.set(ev.ref, item)
        stageItems.push(item)
        break
      }
      case 'text_recorded': {
        const actor = ensureActor(ev.actor)
        actor.lastActiveAt = ev.ts
        actor.entryCount += 1
        const item: MutableOutputItem = {
          id: `ev-${i}`,
          eventIndex: i,
          ts: ev.ts,
          kind: 'output',
          ref: ev.ref,
          actor: ev.actor,
          turn: ev.turn,
          outputKind: 'text',
          content: ev.text,
          forwardedTo: [],
          forwardEvents: [],
          rawEvent: ev,
        }
        outputByRef.set(ev.ref, item)
        stageItems.push(item)
        break
      }
      case 'turn_settled': {
        const actor = ensureActor(ev.actor)
        actor.nextTurn = ev.turn + 1
        actor.lastActiveAt = ev.ts
        pendingDirectorPushes += 1
        break
      }
      case 'director_push_consumed': {
        pendingDirectorPushes = Math.max(0, pendingDirectorPushes - ev.count)
        break
      }
      case 'forwarded': {
        const targetItem = outputByRef.get(ev.ref)
        for (const toActor of ev.to) {
          ensureActor(toActor).inbox.push(ev.rendered)
          if (targetItem && !targetItem.forwardedTo.includes(toActor)) {
            targetItem.forwardedTo.push(toActor)
          }
        }
        if (targetItem) {
          targetItem.forwardEvents.push(ev)
        }
        break
      }
      case 'delivered': {
        for (const toActor of ev.to) {
          ensureActor(toActor).inbox.push(ev.rendered)
        }
        stageItems.push({
          id: `ev-${i}`,
          eventIndex: i,
          ts: ev.ts,
          kind: 'delivery',
          deliveryKind: ev.kind,
          to: [...ev.to],
          content: ev.content,
          rawEvent: ev,
        })
        break
      }
    }
  }

  const actorList: ActorView[] = []
  const actorMap: Record<string, ActorView> = {}
  for (const id of actorOrder) {
    const a = actors.get(id)!
    const view: ActorView = {
      id: a.id,
      persona: a.persona,
      conversationId: a.conversationId,
      allowedTools: [...a.allowedTools],
      nextTurn: a.nextTurn,
      inbox: [...a.inbox],
      status: isLive ? (runtimeStatuses[a.id] ?? a.status) : 'idle',
      lastActiveAt: a.lastActiveAt,
      entryCount: a.entryCount,
    }
    actorList.push(view)
    actorMap[a.id] = view
  }

  return {
    directorConvId,
    pendingSpawn,
    pendingDirectorPushes,
    actors: actorList,
    actorMap,
    stageItems,
    diagnostics: isLive ? runtimeEvents.filter(e => e.type !== 'actor_status') : [],
    appliedEvents: limit,
    totalEvents: events.length,
  }
}

export function filterStageItemsForView(
  items: readonly StageItem[],
  options: { readonly povActor: string | null; readonly showThink: boolean; readonly showSystem: boolean },
): readonly StageItem[] {
  return items.filter(item => {
    if (item.kind === 'system') {
      if (!options.showSystem) return false
      if (options.povActor !== null && item.actor !== options.povActor) return false
      return true
    }
    if (item.kind === 'delivery') {
      if (options.povActor !== null && !item.to.includes(options.povActor)) return false
      return true
    }
    // output item
    if (item.outputKind === 'think' && !options.showThink) {
      return false
    }
    if (options.povActor !== null) {
      const isOwn = item.actor === options.povActor
      const wasForwardedToPov = item.forwardedTo.includes(options.povActor)
      if (!isOwn && !wasForwardedToPov) return false
      if ((item.outputKind === 'think' || item.outputKind === 'recall') && !isOwn) return false
    }
    return true
  })
}
