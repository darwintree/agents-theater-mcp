export const CHARACTER_TOOL_NAMES = ['think', 'speak', 'act', 'perceive', 'recall'] as const
export type CharacterToolName = (typeof CHARACTER_TOOL_NAMES)[number]

export const ENDING_CHARACTER_TOOLS = new Set<CharacterToolName>(['speak', 'act', 'perceive', 'recall'])
export const NON_FORWARDABLE_CHARACTER_TOOLS = new Set<CharacterToolName>(['think', 'perceive', 'recall'])

export const DIRECTOR_TOOL_NAMES = [
  'theater_new',
  'theater_list',
  'theater_spawn',
  'theater_forward',
  'theater_deliver',
  'theater_inspect',
  'theater_state',
  'theater_open_monitor',
] as const
export type DirectorToolName = (typeof DIRECTOR_TOOL_NAMES)[number]

export type ActorRuntimeStatus = 'active' | 'idle'

export type RuntimeEvent =
  | {
      readonly ts: string
      readonly type: 'actor_status'
      readonly actor: string
      readonly status: ActorRuntimeStatus
      readonly detail?: string
    }
  | {
      readonly ts: string
      readonly type: 'tool_error'
      readonly actor: string
      readonly tool: string
      readonly error: string
    }
  | {
      readonly ts: string
      readonly type: 'tool_denied'
      readonly actor: string
      readonly tool: string
      readonly reason: string
    }

export interface TheaterSummary {
  readonly id: string
  readonly title: string | null
  readonly actorCount: number
  readonly eventCount: number
  readonly updatedAt: string | null
}

export interface TheaterRuntimeSnapshot {
  readonly actorStatuses: Readonly<Record<string, ActorRuntimeStatus>>
  readonly recentEvents: readonly RuntimeEvent[]
}

export const DELIVERY_KINDS = ['world', 'perception', 'warning'] as const
export type DeliveryKind = (typeof DELIVERY_KINDS)[number]

export const IDENTIFIER_PATTERN = /^[a-zA-Z0-9_-]+$/
export const ENTRY_REF_PATTERN = /^([a-zA-Z0-9_-]+):t([1-9]\d*):([1-9]\d*)$/

export function isCharacterToolName(value: string): value is CharacterToolName {
  return (CHARACTER_TOOL_NAMES as readonly string[]).includes(value)
}

export function isDirectorToolName(value: string): value is DirectorToolName {
  return (DIRECTOR_TOOL_NAMES as readonly string[]).includes(value)
}

export function parseDeliveryKind(value: unknown): DeliveryKind {
  return value === 'perception' || value === 'warning' || value === 'world' ? value : 'world'
}

export interface ActorSpec {
  readonly id: string
  readonly agent?: string
  readonly card?: string
  readonly persona: string
  readonly allowedTools: readonly CharacterToolName[]
  readonly conversationId?: string
}

export interface PendingSpawn {
  readonly actor: string
  readonly persona: string
  readonly allowedTools: readonly CharacterToolName[]
  readonly queuedAt: string
}

export type OutputEntry =
  | {
      readonly kind: 'tool'
      readonly ref: string
      readonly actor: string
      readonly turn: number
      readonly index: number
      readonly tool: CharacterToolName
      readonly args: Readonly<Record<string, unknown>>
    }
  | {
      readonly kind: 'text'
      readonly ref: string
      readonly actor: string
      readonly turn: number
      readonly index: number
      readonly text: string
    }

export interface ActorTurnRecord {
  readonly turn: number
  readonly inputs: readonly string[]
  readonly entries: readonly OutputEntry[]
}

export type TheaterEvent =
  | { readonly ts: string; readonly type: 'theater_created'; readonly title?: string }
  | { readonly ts: string; readonly type: 'director_bound'; readonly conversationId: string }
  | {
      readonly ts: string
      readonly type: 'spawn_queued'
      readonly actor: string
      readonly agent?: string
      readonly card?: string
      readonly persona: string
      readonly allowedTools: readonly CharacterToolName[]
    }
  | {
      readonly ts: string
      readonly type: 'spawn_cancelled'
      readonly actor: string
      readonly reason: string
    }
  | {
      readonly ts: string
      readonly type: 'actor_bound'
      readonly actor: string
      readonly conversationId: string
      readonly claimedPendingSpawn: boolean
    }
  | {
      readonly ts: string
      readonly type: 'inbox_consumed'
      readonly actor: string
      readonly turn: number
      readonly items: readonly string[]
    }
  | {
      readonly ts: string
      readonly type: 'tool_recorded'
      readonly ref: string
      readonly actor: string
      readonly turn: number
      readonly index: number
      readonly tool: CharacterToolName
      readonly args: Readonly<Record<string, unknown>>
    }
  | {
      readonly ts: string
      readonly type: 'text_recorded'
      readonly ref: string
      readonly actor: string
      readonly turn: number
      readonly index: number
      readonly text: string
    }
  | {
      readonly ts: string
      readonly type: 'turn_settled'
      readonly actor: string
      readonly turn: number
      readonly rendered: string
    }
  | {
      readonly ts: string
      readonly type: 'director_push_consumed'
      readonly count: number
    }
  | {
      readonly ts: string
      readonly type: 'forwarded'
      readonly ref: string
      readonly to: readonly string[]
      readonly rendered: string
    }
  | {
      readonly ts: string
      readonly type: 'delivered'
      readonly to: readonly string[]
      readonly kind: DeliveryKind
      readonly content: string
      readonly rendered: string
    }

export interface TheaterStateSnapshot {
  readonly theaterId: string
  readonly title: string | null
  readonly directorConvId: string | null
  readonly pendingSpawn: string | null
  readonly actors: Readonly<Record<string, {
    readonly conversationId: string | null
    readonly allowedTools: readonly CharacterToolName[]
    readonly nextTurn: number
  }>>
  readonly inboxes: Readonly<Record<string, readonly string[]>>
  readonly pendingDirectorPushes: number
  readonly entryCount: number
}
