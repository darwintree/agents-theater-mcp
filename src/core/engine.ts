import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { JsonlEventStore, type EventStore } from './event-store.js'
import {
  CHARACTER_TOOL_NAMES,
  ENDING_CHARACTER_TOOLS,
  IDENTIFIER_PATTERN,
  NON_FORWARDABLE_CHARACTER_TOOLS,
  isCharacterToolName,
  parseDeliveryKind,
  type ActorRuntimeStatus,
  type ActorSpec,
  type ActorTurnRecord,
  type CharacterToolName,
  type DeliveryKind,
  type OutputEntry,
  type PendingSpawn,
  type RuntimeEvent,
  type TheaterEvent,
  type TheaterRuntimeSnapshot,
  type TheaterStateSnapshot,
  type TheaterSummary,
} from './types.js'

function nowIso(nowMs = Date.now()): string {
  return new Date(nowMs).toISOString()
}

export const DEFAULT_PENDING_SPAWN_TTL_MS = 120_000

export interface TheaterEngineOptions {
  readonly pendingSpawnTtlMs?: number
  readonly now?: () => number
}

function generateTheaterId(nowMs: number): string {
  const d = new Date(nowMs)
  const pad = (n: number): string => String(n).padStart(2, '0')
  const stamp = `${d.getUTCFullYear()}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}_${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`
  const suffix = crypto.randomBytes(2).toString('hex')
  return `perf_${stamp}_${suffix}`
}

function validateIdentifier(label: string, value: string): string {
  if (!IDENTIFIER_PATTERN.test(value)) {
    throw new Error(`Invalid ${label} ${JSON.stringify(value)}: must match ${IDENTIFIER_PATTERN.source}`)
  }
  return value
}

function normalizeAllowedTools(tools?: readonly string[]): readonly CharacterToolName[] {
  if (tools === undefined) return [...CHARACTER_TOOL_NAMES]
  const seen = new Set<CharacterToolName>()
  const resolved: CharacterToolName[] = []
  for (const name of tools) {
    if (!isCharacterToolName(name)) {
      throw new Error(`Unknown character tool ${JSON.stringify(name)}; available: ${CHARACTER_TOOL_NAMES.join(', ')}`)
    }
    if (seen.has(name)) continue
    seen.add(name)
    resolved.push(name)
  }
  if (resolved.length === 0) {
    throw new Error('allowedTools must contain at least one character tool')
  }
  return resolved
}

function dedupeRecipients(to: readonly string[]): readonly string[] {
  if (!Array.isArray(to) || to.length === 0) {
    throw new Error('to must be a non-empty array of actor IDs')
  }
  const seen = new Set<string>()
  const deduped: string[] = []
  for (const raw of to) {
    if (typeof raw !== 'string') {
      throw new Error(`Invalid recipient ${JSON.stringify(raw)}`)
    }
    const id = validateIdentifier('recipient actor id', raw)
    if (seen.has(id)) continue
    seen.add(id)
    deduped.push(id)
  }
  return deduped
}

function stripHostMetadata(args: Readonly<Record<string, unknown>>): Record<string, unknown> {
  const clean: Record<string, unknown> = {}
  for (const [key, value] of Object.entries(args)) {
    if (key === 'toolSummary') continue
    clean[key] = value
  }
  return clean
}

export function renderEntryForDirector(entry: OutputEntry): string {
  if (entry.kind === 'text') {
    return `- (${entry.ref}) text:\n  ${entry.text.replaceAll('\n', '\n  ')}`
  }
  return `- (${entry.ref}) ${entry.tool}: ${JSON.stringify(entry.args)}`
}

export function renderTurnForDirector(actor: string, turn: number, entries: readonly OutputEntry[]): string {
  const header = `[${actor} 本拍产出 (t${turn})]`
  if (entries.length === 0) {
    return `${header}\n(无可见文本或工具调用)`
  }
  return `${header}\n${entries.map(renderEntryForDirector).join('\n')}`
}

export function renderForwardedEntry(entry: OutputEntry): string {
  if (entry.kind === 'text') {
    return `[${entry.actor}] ${entry.text}`
  }
  if (entry.tool === 'speak' && typeof entry.args.content === 'string') {
    const target = typeof entry.args.target === 'string' && entry.args.target.trim() !== ''
      ? entry.args.target.trim()
      : undefined
    return target === undefined
      ? `[${entry.actor} 说] ${entry.args.content}`
      : `[${entry.actor} 对 ${target} 说] ${entry.args.content}`
  }
  if (entry.tool === 'act' && typeof entry.args.content === 'string') {
    return `[${entry.actor} 行动] ${entry.args.content}`
  }
  return `[${entry.actor} (${entry.tool})] ${JSON.stringify(entry.args)}`
}

export function renderDeliveredMessage(content: string, kind: DeliveryKind): string {
  switch (kind) {
    case 'warning':
      return `[世界裁定/驳回] ${content}\n（请直接以角色身份调用 think / speak / act / perceive / recall 重新行动，不要跳出角色道歉或讨论规则。）`
    case 'perception':
      return `[感知/回忆] ${content}`
    case 'world':
      return content
  }
}

interface MutableTurnRecord {
  readonly turn: number
  readonly inputs: string[]
  readonly entries: OutputEntry[]
}

/**
 * Event-sourced Theater state machine for one theater session.
 * All durable state is reconstructed deterministically by folding the EventStore.
 */
export class TheaterEngine {
  private title: string | null = null
  private directorConvId: string | null = null
  private directorBoundAt: string | null = null
  private pendingSpawn: PendingSpawn | null = null
  private readonly specs = new Map<string, ActorSpec>()
  private readonly actorByConvId = new Map<string, string>()
  private readonly convIdByActor = new Map<string, string>()
  private readonly nextTurnByActor = new Map<string, number>()
  private readonly turnsByActor = new Map<string, MutableTurnRecord[]>()
  private readonly currentTurnEntries = new Map<string, OutputEntry[]>()
  private readonly entriesByRef = new Map<string, OutputEntry>()
  private readonly inboxByActor = new Map<string, string[]>()
  private readonly directorPendingPush: string[] = []
  private readonly events: TheaterEvent[] = []
  private readonly eventListeners = new Set<(event: TheaterEvent) => void>()
  private readonly actorRuntimeStatuses = new Map<string, ActorRuntimeStatus>()
  private readonly recentRuntimeEvents: RuntimeEvent[] = []
  private readonly runtimeListeners = new Set<(event: RuntimeEvent) => void>()
  private readonly pendingSpawnTtlMs: number
  private readonly now: () => number

  constructor(
    readonly theaterId: string,
    private readonly store: EventStore,
    options: TheaterEngineOptions = {},
  ) {
    validateIdentifier('theaterId', theaterId)
    this.pendingSpawnTtlMs = options.pendingSpawnTtlMs ?? DEFAULT_PENDING_SPAWN_TTL_MS
    this.now = options.now ?? (() => Date.now())
    for (const event of store.load()) {
      this.events.push(event)
      this.apply(event)
    }
  }

  private emit(event: TheaterEvent): void {
    this.store.append(event)
    this.events.push(event)
    this.apply(event)
    for (const listener of this.eventListeners) {
      listener(event)
    }
  }

  getEvents(): readonly TheaterEvent[] {
    return [...this.events]
  }

  getLastUpdatedAt(): string | null {
    return this.events.at(-1)?.ts ?? null
  }

  subscribe(listener: (event: TheaterEvent) => void): () => void {
    this.eventListeners.add(listener)
    return () => {
      this.eventListeners.delete(listener)
    }
  }

  recordRuntimeEvent(event: RuntimeEvent): void {
    if (event.type === 'actor_status') {
      this.actorRuntimeStatuses.set(event.actor, event.status)
    }
    this.recentRuntimeEvents.push(event)
    if (this.recentRuntimeEvents.length > 100) {
      this.recentRuntimeEvents.splice(0, this.recentRuntimeEvents.length - 100)
    }
    for (const listener of this.runtimeListeners) {
      listener(event)
    }
  }

  getRuntimeSnapshot(): TheaterRuntimeSnapshot {
    const actorStatuses: Record<string, ActorRuntimeStatus> = {}
    for (const [actor, status] of this.actorRuntimeStatuses.entries()) {
      actorStatuses[actor] = status
    }
    return {
      actorStatuses,
      recentEvents: [...this.recentRuntimeEvents],
    }
  }

  subscribeRuntime(listener: (event: RuntimeEvent) => void): () => void {
    this.runtimeListeners.add(listener)
    return () => {
      this.runtimeListeners.delete(listener)
    }
  }

  private ensureTurnRecord(actor: string, turn: number): MutableTurnRecord {
    let list = this.turnsByActor.get(actor)
    if (list === undefined) {
      list = []
      this.turnsByActor.set(actor, list)
    }
    let record = list.find(item => item.turn === turn)
    if (record === undefined) {
      record = { turn, inputs: [], entries: [] }
      list.push(record)
    }
    return record
  }

  private apply(event: TheaterEvent): void {
    switch (event.type) {
      case 'theater_created': {
        if (typeof event.title === 'string' && event.title.trim() !== '') {
          this.title = event.title.trim()
        }
        return
      }
      case 'director_bound': {
        this.directorConvId = event.conversationId
        this.directorBoundAt = event.ts
        return
      }
      case 'spawn_queued': {
        this.pendingSpawn = {
          actor: event.actor,
          persona: event.persona,
          allowedTools: [...event.allowedTools],
          queuedAt: event.ts,
        }
        this.specs.set(event.actor, {
          id: event.actor,
          ...(event.agent !== undefined ? { agent: event.agent } : {}),
          ...(event.card !== undefined ? { card: event.card } : {}),
          persona: event.persona,
          allowedTools: [...event.allowedTools],
        })
        if (!this.nextTurnByActor.has(event.actor)) {
          this.nextTurnByActor.set(event.actor, 1)
        }
        return
      }
      case 'spawn_cancelled': {
        if (this.pendingSpawn?.actor === event.actor) {
          this.pendingSpawn = null
        }
        if (!this.convIdByActor.has(event.actor)) {
          this.specs.delete(event.actor)
          this.nextTurnByActor.delete(event.actor)
        }
        return
      }
      case 'actor_bound': {
        if (event.claimedPendingSpawn && this.pendingSpawn?.actor === event.actor) {
          this.pendingSpawn = null
        }
        const prevConv = this.convIdByActor.get(event.actor)
        if (prevConv !== undefined && prevConv !== event.conversationId) {
          this.actorByConvId.delete(prevConv)
        }
        this.actorByConvId.set(event.conversationId, event.actor)
        this.convIdByActor.set(event.actor, event.conversationId)
        const existing = this.specs.get(event.actor)
        this.specs.set(event.actor, {
          id: event.actor,
          ...(existing?.agent !== undefined ? { agent: existing.agent } : {}),
          ...(existing?.card !== undefined ? { card: existing.card } : {}),
          persona: existing?.persona ?? '',
          allowedTools: existing?.allowedTools ?? [...CHARACTER_TOOL_NAMES],
          conversationId: event.conversationId,
        })
        if (!this.nextTurnByActor.has(event.actor)) {
          this.nextTurnByActor.set(event.actor, 1)
        }
        return
      }
      case 'inbox_consumed': {
        const box = this.inboxByActor.get(event.actor)
        if (box !== undefined) {
          box.splice(0, event.items.length)
        }
        const record = this.ensureTurnRecord(event.actor, event.turn)
        record.inputs.push(...event.items)
        return
      }
      case 'tool_recorded': {
        const entry: OutputEntry = {
          kind: 'tool',
          ref: event.ref,
          actor: event.actor,
          turn: event.turn,
          index: event.index,
          tool: event.tool,
          args: event.args,
        }
        const current = this.currentTurnEntries.get(event.actor) ?? []
        current.push(entry)
        this.currentTurnEntries.set(event.actor, current)
        this.entriesByRef.set(entry.ref, entry)
        this.ensureTurnRecord(event.actor, event.turn).entries.push(entry)
        return
      }
      case 'text_recorded': {
        const entry: OutputEntry = {
          kind: 'text',
          ref: event.ref,
          actor: event.actor,
          turn: event.turn,
          index: event.index,
          text: event.text,
        }
        const current = this.currentTurnEntries.get(event.actor) ?? []
        current.push(entry)
        this.currentTurnEntries.set(event.actor, current)
        this.entriesByRef.set(entry.ref, entry)
        this.ensureTurnRecord(event.actor, event.turn).entries.push(entry)
        return
      }
      case 'turn_settled': {
        this.currentTurnEntries.set(event.actor, [])
        this.nextTurnByActor.set(event.actor, event.turn + 1)
        this.directorPendingPush.push(event.rendered)
        return
      }
      case 'director_push_consumed': {
        this.directorPendingPush.splice(0, event.count)
        return
      }
      case 'forwarded':
      case 'delivered': {
        for (const actor of event.to) {
          let box = this.inboxByActor.get(actor)
          if (box === undefined) {
            box = []
            this.inboxByActor.set(actor, box)
          }
          box.push(event.rendered)
        }
        return
      }
    }
  }

  getTitle(): string | null {
    return this.title
  }

  getDirectorConvId(): string | null {
    return this.directorConvId
  }

  getDirectorBoundAt(): string | null {
    return this.directorBoundAt
  }

  getPendingSpawn(): PendingSpawn | null {
    return this.pendingSpawn
  }

  getActorCount(): number {
    return this.specs.size
  }

  getBoundActorConvIds(): readonly string[] {
    return [...this.actorByConvId.keys()]
  }

  markCreated(title?: string): void {
    const cleanTitle = title?.trim()
    this.emit({
      ts: nowIso(this.now()),
      type: 'theater_created',
      ...(cleanTitle ? { title: cleanTitle } : {}),
    })
  }

  private isPendingSpawnExpired(pending: PendingSpawn): boolean {
    if (this.pendingSpawnTtlMs <= 0) return false
    const queuedMs = Date.parse(pending.queuedAt)
    if (!Number.isFinite(queuedMs)) return false
    return this.now() - queuedMs >= this.pendingSpawnTtlMs
  }

  cancelPendingSpawn(reason: string): PendingSpawn | null {
    if (this.pendingSpawn === null) return null
    const cancelled = this.pendingSpawn
    this.emit({
      ts: nowIso(this.now()),
      type: 'spawn_cancelled',
      actor: cancelled.actor,
      reason,
    })
    return cancelled
  }

  expirePendingSpawnIfStale(): PendingSpawn | null {
    if (this.pendingSpawn === null) return null
    if (!this.isPendingSpawnExpired(this.pendingSpawn)) return null
    return this.cancelPendingSpawn('expired')
  }

  isDirector(conversationId: string): boolean {
    return this.directorConvId !== null && this.directorConvId === conversationId
  }

  getActorByConvId(conversationId: string): string | undefined {
    return this.actorByConvId.get(conversationId)
  }

  getActorSpec(actor: string): ActorSpec | undefined {
    return this.specs.get(actor)
  }

  hasPendingEntries(conversationId: string): boolean {
    const actor = this.actorByConvId.get(conversationId)
    if (actor === undefined) return false
    return (this.currentTurnEntries.get(actor)?.length ?? 0) > 0
  }

  bindDirector(conversationId: string): void {
    if (conversationId.trim() === '') return
    if (this.actorByConvId.has(conversationId)) {
      throw new Error(`Conversation ${conversationId} is already bound to character ${this.actorByConvId.get(conversationId)}`)
    }
    if (this.directorConvId === conversationId) return
    this.emit({ ts: nowIso(this.now()), type: 'director_bound', conversationId })
  }

  /**
   * Queue one Character to be claimed by the next subagent's SessionStart hook.
   * Enforces a strict single slot so concurrent spawns cannot cross-bind identities.
   * Stale unclaimed slots older than `pendingSpawnTtlMs` auto-expire cleanly.
   */
  queueSpawn(input: {
    readonly actor: string
    readonly agent?: string
    readonly card?: string
    readonly persona?: string
    readonly allowedTools?: readonly string[]
  }): PendingSpawn {
    this.expirePendingSpawnIfStale()
    const actor = validateIdentifier('actor', input.actor)
    const agent = input.agent !== undefined && input.agent.trim() !== ''
      ? validateIdentifier('agent', input.agent.trim())
      : undefined
    const card = input.card?.trim() || undefined
    const persona = input.persona?.trim() ?? ''
    if (this.pendingSpawn !== null) {
      throw new Error(
        `Cannot spawn ${JSON.stringify(actor)} while pendingSpawn ${JSON.stringify(this.pendingSpawn.actor)} is still unclaimed; invoke_subagent serially one character at a time`,
      )
    }
    if (this.specs.has(actor)) {
      throw new Error(`Character ${JSON.stringify(actor)} already exists`)
    }
    const allowedTools = normalizeAllowedTools(input.allowedTools)
    const ts = nowIso(this.now())
    this.emit({
      ts,
      type: 'spawn_queued',
      actor,
      ...(agent !== undefined ? { agent } : {}),
      ...(card !== undefined ? { card } : {}),
      persona,
      allowedTools,
    })
    return { actor, persona, allowedTools, queuedAt: ts }
  }

  /** Claim the single pendingSpawn slot on subagent SessionStart. */
  claimPendingSpawn(conversationId: string): PendingSpawn | null {
    this.expirePendingSpawnIfStale()
    if (this.pendingSpawn === null) return null
    if (this.isDirector(conversationId) || this.actorByConvId.has(conversationId)) return null
    const claimed = this.pendingSpawn
    this.emit({
      ts: nowIso(this.now()),
      type: 'actor_bound',
      actor: claimed.actor,
      conversationId,
      claimedPendingSpawn: true,
    })
    return claimed
  }

  private assertKnownRecipients(recipients: readonly string[]): void {
    const unknown = recipients.filter(id => !this.specs.has(id))
    if (unknown.length > 0) {
      const known = [...this.specs.keys()].join(', ') || '(none)'
      throw new Error(
        `Unknown recipient character(s) ${unknown.map(u => JSON.stringify(u)).join(', ')}; known: ${known}`,
      )
    }
  }

  /** Zero-copy pass-through of a recorded Character output entry to selected recipients. */
  forward(ref: string, to: readonly string[]): {
    readonly ref: string
    readonly actor: string
    readonly to: readonly string[]
    readonly notDelivered: readonly string[]
    readonly rendered: string
  } {
    const entry = this.entriesByRef.get(ref)
    if (entry === undefined) {
      throw new Error(`Entry ref ${JSON.stringify(ref)} not found`)
    }
    if (entry.kind === 'tool' && NON_FORWARDABLE_CHARACTER_TOOLS.has(entry.tool)) {
      if (entry.tool === 'perceive') {
        throw new Error(
          `Refusing to forward perceive entry ${JSON.stringify(ref)} verbatim; deliver the perception result privately to ${entry.actor} via theater_deliver(kind: "perception"), and optionally describe observable outward behavior to bystanders via theater_deliver(kind: "world")`,
        )
      }
      throw new Error(`Refusing to forward private ${entry.tool} entry ${JSON.stringify(ref)}`)
    }
    const recipients = dedupeRecipients(to)
    this.assertKnownRecipients(recipients)
    const recipientSet = new Set(recipients)
    const notDelivered = [...this.specs.keys()].filter(id => id !== entry.actor && !recipientSet.has(id))
    const rendered = renderForwardedEntry(entry)
    this.emit({
      ts: nowIso(this.now()),
      type: 'forwarded',
      ref,
      to: recipients,
      rendered,
    })
    return { ref, actor: entry.actor, to: recipients, notDelivered, rendered }
  }

  /** Targeted world narration, perception result, or supervisory warning. */
  deliver(to: readonly string[], content: string, rawKind?: unknown): {
    readonly to: readonly string[]
    readonly notDelivered: readonly string[]
    readonly kind: DeliveryKind
    readonly rendered: string
  } {
    const recipients = dedupeRecipients(to)
    this.assertKnownRecipients(recipients)
    if (content.trim() === '') {
      throw new Error('deliver content must be non-empty')
    }
    const recipientSet = new Set(recipients)
    const notDelivered = [...this.specs.keys()].filter(id => !recipientSet.has(id))
    const kind = parseDeliveryKind(rawKind)
    const rendered = renderDeliveredMessage(content, kind)
    this.emit({
      ts: nowIso(this.now()),
      type: 'delivered',
      to: recipients,
      kind,
      content,
      rendered,
    })
    return { to: recipients, notDelivered, kind, rendered }
  }

  /**
   * Commit one Character tool call authoritatively via PostToolUse's unforgeable conversationId.
   * Strips host-injected `toolSummary` and enforces per-actor `allowedTools`.
   */
  recordToolByConvId(
    conversationId: string,
    tool: CharacterToolName,
    rawArgs: Readonly<Record<string, unknown>>,
  ): {
    readonly entry: OutputEntry
    readonly shouldTerminate: boolean
    readonly allowed: boolean
  } | null {
    const actor = this.actorByConvId.get(conversationId)
    if (actor === undefined) return null
    const spec = this.specs.get(actor)
    const allowed = spec === undefined || spec.allowedTools.includes(tool)
    const turn = this.nextTurnByActor.get(actor) ?? 1
    const current = this.currentTurnEntries.get(actor) ?? []
    const index = current.length + 1
    const ref = `${actor}:t${turn}:${index}`
    const cleanArgs = stripHostMetadata(rawArgs)
    this.emit({
      ts: nowIso(this.now()),
      type: 'tool_recorded',
      ref,
      actor,
      turn,
      index,
      tool,
      args: cleanArgs,
    })
    const entry = this.entriesByRef.get(ref)!
    return {
      entry,
      shouldTerminate: ENDING_CHARACTER_TOOLS.has(tool),
      allowed,
    }
  }

  /** Record a plain-text derailment entry when a Character stops without calling an ending tool. */
  recordPlainTextByConvId(conversationId: string, text: string): OutputEntry | null {
    const actor = this.actorByConvId.get(conversationId)
    if (actor === undefined || text.trim() === '') return null
    const turn = this.nextTurnByActor.get(actor) ?? 1
    const current = this.currentTurnEntries.get(actor) ?? []
    const index = current.length + 1
    const ref = `${actor}:t${turn}:${index}`
    this.emit({
      ts: nowIso(this.now()),
      type: 'text_recorded',
      ref,
      actor,
      turn,
      index,
      text: text.trim(),
    })
    return this.entriesByRef.get(ref) ?? null
  }

  /** Settle the active turn for a bound Character and enqueue its rendered summary for the Director. */
  flushTurnByConvId(conversationId: string): string | null {
    const actor = this.actorByConvId.get(conversationId)
    if (actor === undefined) return null
    const turn = this.nextTurnByActor.get(actor) ?? 1
    const entries = this.currentTurnEntries.get(actor) ?? []
    const rendered = renderTurnForDirector(actor, turn, entries)
    this.emit({
      ts: nowIso(this.now()),
      type: 'turn_settled',
      actor,
      turn,
      rendered,
    })
    return rendered
  }

  /** Drain all queued world/forwarded messages for a Character at PreInvocation(invocationNum === 0). */
  drainActorInboxByConvId(conversationId: string): string | null {
    const actor = this.actorByConvId.get(conversationId)
    if (actor === undefined) return null
    const box = this.inboxByActor.get(actor)
    if (box === undefined || box.length === 0) return null
    const items = [...box]
    const turn = this.nextTurnByActor.get(actor) ?? 1
    this.emit({
      ts: nowIso(this.now()),
      type: 'inbox_consumed',
      actor,
      turn,
      items,
    })
    return items.join('\n\n')
  }

  /** Drain all settled Character turn pushes waiting for the Director's next PreInvocation. */
  drainDirectorPush(): string | null {
    if (this.directorPendingPush.length === 0) return null
    const items = [...this.directorPendingPush]
    this.emit({
      ts: nowIso(this.now()),
      type: 'director_push_consumed',
      count: items.length,
    })
    return items.join('\n\n')
  }

  /** Read-only Pull view of a Character's persona, allowed tools, and recent turns (no CoT). */
  inspect(actorInput: string, limit = 10): string {
    const actor = validateIdentifier('actor', actorInput)
    const spec = this.specs.get(actor)
    if (spec === undefined) {
      const known = [...this.specs.keys()].join(', ') || '(none)'
      throw new Error(`Unknown character ${JSON.stringify(actor)}; known: ${known}`)
    }
    const turns: readonly ActorTurnRecord[] = this.turnsByActor.get(actor) ?? []
    const effectiveLimit = Math.max(1, Math.floor(limit))
    const recent = turns.slice(-effectiveLimit)
    const sections: string[] = [
      `[角色档案: ${spec.id}]`,
      ...(spec.agent !== undefined ? [`预置子代理: ${spec.agent}`] : []),
      `会话 ID: ${spec.conversationId ?? '(尚未认领)'}`,
      `允许工具: ${spec.allowedTools.join(', ')}`,
    ]
    if (spec.card !== undefined) {
      sections.push(`预置角色卡:\n${spec.card}`)
      if (spec.persona !== '') {
        sections.push(`本场补充设定:\n${spec.persona}`)
      }
    } else {
      sections.push(`设定:\n${spec.persona || '(内置于预置角色 Agent)'}`)
    }
    if (recent.length === 0) {
      sections.push('[历史记录]\n(尚未行动)')
      return sections.join('\n\n')
    }
    const lines = [`[近期历史 (共 ${turns.length} 拍，展示最近 ${recent.length} 拍)]`]
    for (const turn of recent) {
      lines.push(`--- t${turn.turn} ---`)
      if (turn.inputs.length > 0) {
        lines.push('收到可见信息:')
        for (const input of turn.inputs) {
          lines.push(`  ${input.replaceAll('\n', '\n  ')}`)
        }
      }
      lines.push(renderTurnForDirector(spec.id, turn.turn, turn.entries))
    }
    sections.push(lines.join('\n'))
    return sections.join('\n\n')
  }

  getStateSnapshot(): TheaterStateSnapshot {
    const actors: Record<string, {
      readonly conversationId: string | null
      readonly allowedTools: readonly CharacterToolName[]
      readonly nextTurn: number
    }> = {}
    for (const [id, spec] of this.specs.entries()) {
      actors[id] = {
        conversationId: spec.conversationId ?? null,
        allowedTools: [...spec.allowedTools],
        nextTurn: this.nextTurnByActor.get(id) ?? 1,
      }
    }
    const inboxes: Record<string, readonly string[]> = {}
    for (const [id, items] of this.inboxByActor.entries()) {
      inboxes[id] = [...items]
    }
    return {
      theaterId: this.theaterId,
      title: this.title,
      directorConvId: this.directorConvId,
      pendingSpawn: this.pendingSpawn?.actor ?? null,
      actors,
      inboxes,
      pendingDirectorPushes: this.directorPendingPush.length,
      entryCount: this.entriesByRef.size,
    }
  }
}

/**
 * Multi-performance Theater registry backed by append-only JSONL EventStores on disk.
 * Maintains server-wide `conversationId -> theaterId` routing indexes and enforces the
 * global single-slot `pendingSpawn` guard across concurrent performances.
 */
export class TheaterRegistry {
  private readonly engines = new Map<string, TheaterEngine>()
  private readonly actorTheaterByConvId = new Map<string, string>()
  private readonly directorTheaterByConvId = new Map<string, { readonly theaterId: string; readonly boundAt: string }>()
  private readonly theatersChangeListeners = new Set<() => void>()
  private activeTheaterId: string | null = null
  private readonly now: () => number

  constructor(
    private readonly dataDir: string,
    private readonly options: TheaterEngineOptions = {},
  ) {
    this.now = options.now ?? (() => Date.now())
    this.loadExistingTheaters()
  }

  private loadExistingTheaters(): void {
    const resolvedDir = path.resolve(this.dataDir)
    if (!fs.existsSync(resolvedDir)) return
    let newest: { id: string; updatedAt: string } | null = null
    for (const entry of fs.readdirSync(resolvedDir, { withFileTypes: true })) {
      if (!entry.isDirectory() || !IDENTIFIER_PATTERN.test(entry.name)) continue
      const filePath = path.join(resolvedDir, entry.name, 'events.jsonl')
      if (!fs.existsSync(filePath)) continue
      const engine = this.get(entry.name)
      const updatedAt = engine.getLastUpdatedAt()
      if (updatedAt !== null && (newest === null || updatedAt.localeCompare(newest.updatedAt) > 0)) {
        newest = { id: entry.name, updatedAt }
      }
    }
    if (newest !== null) {
      this.activeTheaterId = newest.id
    }
  }

  private notifyTheatersChange(): void {
    for (const listener of this.theatersChangeListeners) {
      listener()
    }
  }

  private indexDirector(convId: string, theaterId: string, boundAt: string): void {
    const existing = this.directorTheaterByConvId.get(convId)
    if (existing === undefined || boundAt.localeCompare(existing.boundAt) >= 0) {
      this.directorTheaterByConvId.set(convId, { theaterId, boundAt })
    }
  }

  private attachEngine(engine: TheaterEngine): void {
    const dirConvId = engine.getDirectorConvId()
    const dirBoundAt = engine.getDirectorBoundAt()
    if (dirConvId !== null) {
      this.indexDirector(dirConvId, engine.theaterId, dirBoundAt ?? '')
    }
    for (const actorConvId of engine.getBoundActorConvIds()) {
      this.actorTheaterByConvId.set(actorConvId, engine.theaterId)
    }

    engine.subscribe(event => {
      if (event.type === 'theater_created') {
        this.activeTheaterId = engine.theaterId
        this.notifyTheatersChange()
        return
      }
      if (event.type === 'director_bound') {
        this.indexDirector(event.conversationId, engine.theaterId, event.ts)
        if (this.activeTheaterId === null) {
          this.activeTheaterId = engine.theaterId
        }
      } else if (event.type === 'actor_bound') {
        this.actorTheaterByConvId.set(event.conversationId, engine.theaterId)
      }
      if (engine.getEvents().length === 1) {
        if (this.activeTheaterId === null) {
          this.activeTheaterId = engine.theaterId
        }
        this.notifyTheatersChange()
      }
    })
  }

  subscribeTheatersChange(listener: () => void): () => void {
    this.theatersChangeListeners.add(listener)
    return () => {
      this.theatersChangeListeners.delete(listener)
    }
  }

  touchDirector(conversationId: string, theaterId: string): void {
    if (conversationId.trim() === '') return
    const normalized = validateIdentifier('theaterId', theaterId)
    this.directorTheaterByConvId.set(conversationId, {
      theaterId: normalized,
      boundAt: nowIso(this.now()),
    })
  }

  getActiveTheaterId(): string | null {
    return this.activeTheaterId
  }

  getTheaterIdByActorConvId(conversationId: string): string | undefined {
    return this.actorTheaterByConvId.get(conversationId)
  }

  getTheaterIdByDirectorConvId(conversationId: string): string | undefined {
    return this.directorTheaterByConvId.get(conversationId)?.theaterId
  }

  isKnownConvId(conversationId: string): boolean {
    return this.actorTheaterByConvId.has(conversationId) || this.directorTheaterByConvId.has(conversationId)
  }

  get(theaterId = 'default'): TheaterEngine {
    const normalized = validateIdentifier('theaterId', theaterId)
    let engine = this.engines.get(normalized)
    if (engine === undefined) {
      engine = new TheaterEngine(normalized, new JsonlEventStore(this.dataDir, normalized), this.options)
      this.engines.set(normalized, engine)
      this.attachEngine(engine)
    }
    return engine
  }

  has(theaterId: string): boolean {
    const normalized = validateIdentifier('theaterId', theaterId)
    const loaded = this.engines.get(normalized)
    if (loaded !== undefined && loaded.getEvents().length > 0) return true
    const filePath = path.join(path.resolve(this.dataDir), normalized, 'events.jsonl')
    return fs.existsSync(filePath)
  }

  peek(theaterId: string): TheaterEngine | null {
    const normalized = validateIdentifier('theaterId', theaterId)
    if (!this.has(normalized)) return null
    return this.get(normalized)
  }

  createTheater(input: { readonly title?: string } = {}): TheaterEngine {
    let id = generateTheaterId(this.now())
    while (this.has(id)) {
      id = generateTheaterId(this.now())
    }
    const engine = this.get(id)
    engine.markCreated(input.title)
    this.activeTheaterId = id
    return engine
  }

  /** Find the single active (non-expired) unclaimed pendingSpawn across all performances. */
  findGlobalPendingSpawn(): { readonly engine: TheaterEngine; readonly pending: PendingSpawn } | null {
    for (const engine of this.engines.values()) {
      engine.expirePendingSpawnIfStale()
      const pending = engine.getPendingSpawn()
      if (pending !== null) {
        return { engine, pending }
      }
    }
    return null
  }

  /**
   * Enforces the server-wide single-slot `pendingSpawn` across all performances
   * because Antigravity SessionStart hooks carry no parentConversationId.
   */
  queueSpawn(
    theaterId: string,
    input: {
      readonly actor: string
      readonly agent?: string
      readonly card?: string
      readonly persona?: string
      readonly allowedTools?: readonly string[]
    },
  ): PendingSpawn {
    const normalized = validateIdentifier('theaterId', theaterId)
    const active = this.findGlobalPendingSpawn()
    if (active !== null && active.engine.theaterId !== normalized) {
      throw new Error(
        `Cannot spawn ${JSON.stringify(input.actor)} in theater ${JSON.stringify(normalized)} while theater ${JSON.stringify(active.engine.theaterId)} still has unclaimed pendingSpawn ${JSON.stringify(active.pending.actor)}; invoke_subagent serially one character at a time`,
      )
    }
    const engine = this.get(normalized)
    return engine.queueSpawn(input)
  }

  resolveForDirector(explicitTheaterId?: string, urlDefaultTheaterId?: string): TheaterEngine {
    const explicit = explicitTheaterId?.trim()
    if (explicit) {
      const normalized = validateIdentifier('theaterId', explicit)
      if (!this.has(normalized)) {
        const known = this.listTheaters().map(t => t.id).join(', ') || '(none)'
        throw new Error(`Theater ${JSON.stringify(normalized)} not found; existing: ${known}`)
      }
      return this.get(normalized)
    }
    const urlDefault = urlDefaultTheaterId?.trim()
    if (urlDefault) {
      return this.get(urlDefault)
    }
    if (this.activeTheaterId !== null) {
      return this.get(this.activeTheaterId)
    }
    throw new Error('No active theater; call theater_new first')
  }

  listTheaters(): readonly TheaterSummary[] {
    const ids = new Set<string>()
    for (const [id, engine] of this.engines.entries()) {
      if (engine.getEvents().length > 0) ids.add(id)
    }
    const resolvedDir = path.resolve(this.dataDir)
    if (fs.existsSync(resolvedDir)) {
      for (const entry of fs.readdirSync(resolvedDir, { withFileTypes: true })) {
        if (!entry.isDirectory() || !IDENTIFIER_PATTERN.test(entry.name)) continue
        const filePath = path.join(resolvedDir, entry.name, 'events.jsonl')
        if (fs.existsSync(filePath)) {
          ids.add(entry.name)
        }
      }
    }
    const summaries: TheaterSummary[] = []
    for (const id of ids) {
      const engine = this.get(id)
      const events = engine.getEvents()
      if (events.length === 0) continue
      summaries.push({
        id,
        title: engine.getTitle(),
        actorCount: engine.getActorCount(),
        eventCount: events.length,
        updatedAt: engine.getLastUpdatedAt(),
      })
    }
    summaries.sort((a, b) => {
      if (a.updatedAt === b.updatedAt) return a.id.localeCompare(b.id)
      if (a.updatedAt === null) return 1
      if (b.updatedAt === null) return -1
      return b.updatedAt.localeCompare(a.updatedAt)
    })
    return summaries
  }
}
