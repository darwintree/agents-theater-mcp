import fs from 'node:fs'
import type { TheaterEngine, TheaterRegistry } from '../core/engine.js'
import {
  CHARACTER_TOOL_NAMES,
  DIRECTOR_TOOL_NAMES,
  IDENTIFIER_PATTERN,
  type CharacterToolName,
  type DirectorToolName,
} from '../core/types.js'

export interface AntigravityToolCallPayload {
  readonly id?: string
  readonly name?: string
  readonly args?: Readonly<Record<string, unknown>>
}

export interface AntigravityHookInput {
  readonly hookEventName?: string
  readonly conversationId?: string
  readonly invocationNum?: number
  readonly initialNumSteps?: number
  readonly stepIdx?: number
  readonly toolCall?: AntigravityToolCallPayload
  readonly error?: string
  readonly terminationReason?: string
  readonly transcriptPath?: string
  readonly lastUserInput?: string
}

export interface AntigravityHookOutput {
  readonly decision?: 'allow' | 'deny' | 'ask' | 'force_ask'
  readonly reason?: string
  readonly injectSteps?: readonly (
    | { readonly userMessage: string }
    | { readonly systemMessage: { readonly systemMessage: string } }
  )[]
  readonly terminationBehavior?: '' | 'terminate' | 'force_continue'
}

interface ResolvedToolInvocation {
  readonly toolName: string
  readonly args: Readonly<Record<string, unknown>>
}

function unwrapToolInvocation(toolCall?: AntigravityToolCallPayload): ResolvedToolInvocation | null {
  if (toolCall === undefined || typeof toolCall.name !== 'string') return null
  if (toolCall.name === 'call_mcp_tool') {
    const toolName = typeof toolCall.args?.ToolName === 'string' ? toolCall.args.ToolName : ''
    const rawArgs = toolCall.args?.Arguments
    const args = typeof rawArgs === 'object' && rawArgs !== null && !Array.isArray(rawArgs)
      ? (rawArgs as Record<string, unknown>)
      : {}
    return { toolName, args }
  }
  return {
    toolName: toolCall.name,
    args: toolCall.args ?? {},
  }
}

function matchCharacterTool(toolName: string): CharacterToolName | null {
  for (const canonical of CHARACTER_TOOL_NAMES) {
    if (toolName === canonical || toolName.endsWith(`_${canonical}`)) {
      return canonical
    }
  }
  return null
}

function matchDirectorTool(toolName: string): DirectorToolName | null {
  for (const canonical of DIRECTOR_TOOL_NAMES) {
    if (toolName === canonical || toolName.endsWith(`_${canonical}`)) {
      return canonical
    }
  }
  return null
}

function readLastAssistantTextFromTranscript(transcriptPath?: string): string | null {
  if (typeof transcriptPath !== 'string' || transcriptPath.trim() === '') return null
  if (!fs.existsSync(transcriptPath)) return null
  try {
    const raw = fs.readFileSync(transcriptPath, 'utf8')
    const lines = raw.split('\n')
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i]?.trim()
      if (!line) continue
      const parsed = JSON.parse(line) as { type?: string; content?: unknown }
      if (parsed.type === 'PLANNER_RESPONSE') {
        return typeof parsed.content === 'string' && parsed.content.trim() !== ''
          ? parsed.content.trim()
          : null
      }
    }
  } catch {
    return null
  }
  return null
}

/**
 * Antigravity App lifecycle Hook adapter for one or more TheaterEngines.
 * Holds only ephemeral per-turn `terminatePending` flags; all durable state lives in TheaterEngine.
 */
export class AntigravityHookAdapter {
  private readonly terminatePending = new Set<string>()

  private flagKey(theaterId: string, convId: string): string {
    return `${theaterId}:${convId}`
  }

  /**
   * Resolve which TheaterEngine should handle an incoming Antigravity Hook event across
   * multiple performances using unforgeable `conversationId` routing and the global
   * single-slot `pendingSpawn` guard. Returns `null` for unrelated Antigravity sessions.
   */
  resolveEngine(
    registry: TheaterRegistry,
    payload: AntigravityHookInput,
    explicitTheaterId?: string,
  ): TheaterEngine | null {
    if (explicitTheaterId !== undefined && explicitTheaterId.trim() !== '') {
      return registry.get(explicitTheaterId.trim())
    }

    const event = payload.hookEventName
    const convId = payload.conversationId
    if (typeof event !== 'string' || typeof convId !== 'string' || convId.trim() === '') {
      return null
    }

    if (event === 'SessionStart') {
      if (registry.isKnownConvId(convId)) return null
      const active = registry.findGlobalPendingSpawn()
      return active?.engine ?? null
    }

    const actorTheaterId = registry.getTheaterIdByActorConvId(convId)
    if (actorTheaterId !== undefined) {
      return registry.get(actorTheaterId)
    }

    if (event === 'PreInvocation') {
      const directorTheaterId = registry.getTheaterIdByDirectorConvId(convId)
      return directorTheaterId !== undefined ? registry.get(directorTheaterId) : null
    }

    if (event === 'PostToolUse') {
      if (typeof payload.error === 'string' && payload.error.trim() !== '') {
        return null
      }
      const unwrapped = unwrapToolInvocation(payload.toolCall)
      if (unwrapped === null) return null
      const dirTool = matchDirectorTool(unwrapped.toolName)
      if (dirTool === null || dirTool === 'theater_list') return null

      const argTheaterId = typeof unwrapped.args.theaterId === 'string'
        && IDENTIFIER_PATTERN.test(unwrapped.args.theaterId.trim())
        ? unwrapped.args.theaterId.trim()
        : undefined

      const targetId = argTheaterId ?? registry.getActiveTheaterId()
      if (targetId === null || !registry.has(targetId)) {
        return null
      }
      const engine = registry.get(targetId)
      registry.touchDirector(convId, engine.theaterId)
      return engine
    }

    return null
  }

  handleWithRegistry(
    registry: TheaterRegistry,
    payload: AntigravityHookInput,
    explicitTheaterId?: string,
  ): AntigravityHookOutput {
    const engine = this.resolveEngine(registry, payload, explicitTheaterId)
    if (engine === null) return {}
    return this.handle(engine, payload)
  }

  handle(engine: TheaterEngine, payload: AntigravityHookInput): AntigravityHookOutput {
    const event = payload.hookEventName
    const convId = payload.conversationId
    if (typeof event !== 'string' || typeof convId !== 'string' || convId === '') {
      return {}
    }

    const key = this.flagKey(engine.theaterId, convId)

    if (event === 'SessionStart') {
      const claimed = engine.claimPendingSpawn(convId)
      if (claimed === null) return {}
      if (claimed.persona.trim() === '') return {}
      return {
        injectSteps: [{
          systemMessage: {
            systemMessage: `[角色设定: ${claimed.actor}]\n${claimed.persona}`,
          },
        }],
      }
    }

    if (event === 'PreInvocation') {
      if (engine.isDirector(convId)) {
        const pushed = engine.drainDirectorPush()
        if (pushed === null) return {}
        return {
          injectSteps: [{ systemMessage: { systemMessage: pushed } }],
        }
      }
      const actor = engine.getActorByConvId(convId)
      if (actor !== undefined) {
        engine.recordRuntimeEvent({
          ts: new Date().toISOString(),
          type: 'actor_status',
          actor,
          status: 'active',
          detail: payload.invocationNum === 0 ? 'wake' : `step:${payload.invocationNum ?? 0}`,
        })
      }
      // Strictly drain character inbox ONLY at invocationNum === 0 (start of a fresh wake-up)
      // to prevent mid-turn message injection right after `think`.
      if (actor !== undefined && payload.invocationNum === 0) {
        const delivered = engine.drainActorInboxByConvId(convId)
        if (delivered === null) return {}
        return {
          injectSteps: [{ userMessage: delivered }],
        }
      }
      return {}
    }

    if (event === 'PreToolUse') {
      const actor = engine.getActorByConvId(convId)
      if (actor === undefined) return {}
      const unwrapped = unwrapToolInvocation(payload.toolCall)
      if (unwrapped === null) return {}
      if (matchDirectorTool(unwrapped.toolName) !== null) {
        const reason = `Character ${actor} is not permitted to invoke Director tool ${unwrapped.toolName}`
        engine.recordRuntimeEvent({
          ts: new Date().toISOString(),
          type: 'tool_denied',
          actor,
          tool: unwrapped.toolName,
          reason,
        })
        return {
          decision: 'deny',
          reason,
        }
      }
      const charTool = matchCharacterTool(unwrapped.toolName)
      if (charTool !== null) {
        const spec = engine.getActorSpec(actor)
        if (spec !== undefined && !spec.allowedTools.includes(charTool)) {
          const reason = `Character ${actor} is not permitted to use tool ${charTool}`
          engine.recordRuntimeEvent({
            ts: new Date().toISOString(),
            type: 'tool_denied',
            actor,
            tool: charTool,
            reason,
          })
          return {
            decision: 'deny',
            reason,
          }
        }
      }
      return {}
    }

    if (event === 'PostToolUse') {
      const unwrapped = unwrapToolInvocation(payload.toolCall)
      // Never commit failed or timed-out tool calls into the Event Log,
      // but surface an ephemeral diagnostic event for live monitors.
      if (typeof payload.error === 'string' && payload.error.trim() !== '') {
        const actor = engine.getActorByConvId(convId)
        if (actor !== undefined) {
          engine.recordRuntimeEvent({
            ts: new Date().toISOString(),
            type: 'tool_error',
            actor,
            tool: unwrapped?.toolName ?? 'unknown',
            error: payload.error.trim(),
          })
        }
        return {}
      }
      if (unwrapped === null) return {}

      // Auto-bind Director conversation on its first successful theater-scoped tool call.
      const dirTool = matchDirectorTool(unwrapped.toolName)
      if (dirTool !== null && dirTool !== 'theater_list' && engine.getActorByConvId(convId) === undefined) {
        engine.bindDirector(convId)
        return {}
      }

      // Authoritative Character action commit via unforgeable conversationId.
      const charTool = matchCharacterTool(unwrapped.toolName)
      if (charTool !== null && engine.getActorByConvId(convId) !== undefined) {
        const recorded = engine.recordToolByConvId(convId, charTool, unwrapped.args)
        if (recorded !== null && recorded.shouldTerminate) {
          this.terminatePending.add(key)
        }
      }
      return {}
    }

    if (event === 'PostInvocation') {
      if (!this.terminatePending.has(key)) return {}
      this.terminatePending.delete(key)
      engine.flushTurnByConvId(convId)
      const actor = engine.getActorByConvId(convId)
      if (actor !== undefined) {
        engine.recordRuntimeEvent({
          ts: new Date().toISOString(),
          type: 'actor_status',
          actor,
          status: 'idle',
          detail: 'turn_settled',
        })
      }
      return { terminationBehavior: 'terminate' }
    }

    if (event === 'Stop') {
      // Bitter Lesson fallback: if a Character stops cleanly without calling an ending tool
      // (e.g. plain-text derailment or think-only turn), still capture and push to Director.
      const actor = engine.getActorByConvId(convId)
      if (actor === undefined) return {}
      engine.recordRuntimeEvent({
        ts: new Date().toISOString(),
        type: 'actor_status',
        actor,
        status: 'idle',
        detail: payload.terminationReason ?? 'stop',
      })
      if (payload.terminationReason === 'TERMINAL_CUSTOM_HOOK') return {}
      if (payload.terminationReason === 'NO_TOOL_CALL') {
        const plainText = readLastAssistantTextFromTranscript(payload.transcriptPath)
        if (plainText !== null) {
          engine.recordPlainTextByConvId(convId, plainText)
        }
        if (engine.hasPendingEntries(convId)) {
          engine.flushTurnByConvId(convId)
        }
      }
      return {}
    }

    return {}
  }
}
