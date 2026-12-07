import { JsonlEventStore, type EventStore } from './event-store.js'
import {
  CHARACTER_TOOL_NAMES,
  ENDING_CHARACTER_TOOLS,
  IDENTIFIER_PATTERN,
  isCharacterToolName,
  parseDeliveryKind,
  type ActorSpec,
  type ActorTurnRecord,
  type CharacterToolName,
  type DeliveryKind,
  type OutputEntry,
  type PendingSpawn,
  type TheaterEvent,
  type TheaterStateSnapshot,
} from './types.js'

function nowIso(): string {
  return new Date().toISOString()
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
  if (entry.tool === 'perceive' && typeof entry.args.content === 'string') {
    return `[${entry.actor} 探查] ${entry.args.content}`
  }
  return `[${entry.actor} (${entry.tool})] ${JSON.stringify(entry.args)}`
}

export function renderDeliveredMessage(content: string, kind: DeliveryKind): string {
  switch (kind) {
    case 'warning':
      return `[警告] ${content}`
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
  private directorConvId: string | null = null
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

  constructor(
    readonly theaterId: string,
    private readonly store: EventStore,
  ) {
    validateIdentifier('theaterId', theaterId)
    for (const event of store.load()) {
      this.apply(event)
    }
  }

  private emit(event: TheaterEvent): void {
    this.store.append(event)
    this.apply(event)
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
      case 'director_bound': {
        this.directorConvId = event.conversationId
        return
      }
      case 'spawn_queued': {
        this.pendingSpawn = {
          actor: event.actor,
          persona: event.persona,
          allowedTools: [...event.allowedTools],
        }
        this.specs.set(event.actor, {
          id: event.actor,
          persona: event.persona,
          allowedTools: [...event.allowedTools],
        })
        if (!this.nextTurnByActor.has(event.actor)) {
          this.nextTurnByActor.set(event.actor, 1)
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

  getDirectorConvId(): string | null {
    return this.directorConvId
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
    this.emit({ ts: nowIso(), type: 'director_bound', conversationId })
  }

  /**
   * Queue one Character to be claimed by the next subagent's SessionStart hook.
   * Enforces a strict single slot so concurrent spawns cannot cross-bind identities.
   */
  queueSpawn(input: {
    readonly actor: string
    readonly persona?: string
    readonly allowedTools?: readonly string[]
  }): PendingSpawn {
    const actor = validateIdentifier('actor', input.actor)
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
    this.emit({
      ts: nowIso(),
      type: 'spawn_queued',
      actor,
      persona,
      allowedTools,
    })
    return { actor, persona, allowedTools }
  }

  /** Claim the single pendingSpawn slot on subagent SessionStart. */
  claimPendingSpawn(conversationId: string): PendingSpawn | null {
    if (this.pendingSpawn === null) return null
    if (this.isDirector(conversationId) || this.actorByConvId.has(conversationId)) return null
    const claimed = this.pendingSpawn
    this.emit({
      ts: nowIso(),
      type: 'actor_bound',
      actor: claimed.actor,
      conversationId,
      claimedPendingSpawn: true,
    })
    return claimed
  }

  /** Manual binding / cold recovery escape hatch. */
  bindActor(actorInput: string, conversationId: string): { readonly actor: string; readonly conversationId: string } {
    const actor = validateIdentifier('actor', actorInput)
    if (conversationId.trim() === '') {
      throw new Error('conversationId must be non-empty')
    }
    if (this.isDirector(conversationId)) {
      throw new Error(`Cannot bind director conversation ${conversationId} as character ${actor}`)
    }
    const claimedPendingSpawn = this.pendingSpawn?.actor === actor
    this.emit({
      ts: nowIso(),
      type: 'actor_bound',
      actor,
      conversationId,
      claimedPendingSpawn,
    })
    return { actor, conversationId }
  }

  /** Zero-copy pass-through of a recorded Character output entry to selected recipients. */
  forward(ref: string, to: readonly string[]): {
    readonly ref: string
    readonly to: readonly string[]
    readonly rendered: string
  } {
    const entry = this.entriesByRef.get(ref)
    if (entry === undefined) {
      throw new Error(`Entry ref ${JSON.stringify(ref)} not found`)
    }
    if (entry.kind === 'tool' && entry.tool === 'think') {
      throw new Error(`Refusing to forward private think entry ${JSON.stringify(ref)}`)
    }
    const recipients = dedupeRecipients(to)
    const rendered = renderForwardedEntry(entry)
    this.emit({
      ts: nowIso(),
      type: 'forwarded',
      ref,
      to: recipients,
      rendered,
    })
    return { ref, to: recipients, rendered }
  }

  /** Targeted world narration, perception result, or supervisory warning. */
  deliver(to: readonly string[], content: string, rawKind?: unknown): {
    readonly to: readonly string[]
    readonly kind: DeliveryKind
    readonly rendered: string
  } {
    const recipients = dedupeRecipients(to)
    if (content.trim() === '') {
      throw new Error('deliver content must be non-empty')
    }
    const kind = parseDeliveryKind(rawKind)
    const rendered = renderDeliveredMessage(content, kind)
    this.emit({
      ts: nowIso(),
      type: 'delivered',
      to: recipients,
      kind,
      content,
      rendered,
    })
    return { to: recipients, kind, rendered }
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
      ts: nowIso(),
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
      ts: nowIso(),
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
      ts: nowIso(),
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
      ts: nowIso(),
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
      ts: nowIso(),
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
      `会话 ID: ${spec.conversationId ?? '(尚未认领)'}`,
      `允许工具: ${spec.allowedTools.join(', ')}`,
      `设定:\n${spec.persona || '(内置于预置角色 Agent)'}`,
    ]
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
      directorConvId: this.directorConvId,
      pendingSpawn: this.pendingSpawn?.actor ?? null,
      actors,
      inboxes,
      pendingDirectorPushes: this.directorPendingPush.length,
      refs: [...this.entriesByRef.values()],
    }
  }
}

/** Lazy per-theaterId registry backed by append-only JSONL EventStores on disk. */
export class TheaterRegistry {
  private readonly engines = new Map<string, TheaterEngine>()

  constructor(private readonly dataDir: string) {}

  get(theaterId = 'default'): TheaterEngine {
    const normalized = validateIdentifier('theaterId', theaterId)
    let engine = this.engines.get(normalized)
    if (engine === undefined) {
      engine = new TheaterEngine(normalized, new JsonlEventStore(this.dataDir, normalized))
      this.engines.set(normalized, engine)
    }
    return engine
  }
}
