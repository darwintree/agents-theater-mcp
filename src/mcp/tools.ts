import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import type { TheaterEngine, TheaterRegistry } from '../core/engine.js'
import { CHARACTER_TOOL_NAMES, DELIVERY_KINDS, IDENTIFIER_PATTERN } from '../core/types.js'
import { loadMonitorHtml } from '../ui/load-monitor-html.js'

export type McpRole = 'director' | 'character' | 'all'

export const MONITOR_APP_URI = 'ui://theater/monitor.html'
export const MONITOR_APP_MIME = 'text/html;profile=mcp-app'

export interface TheaterMcpOptions {
  readonly registry?: TheaterRegistry
  readonly engine?: TheaterEngine
  readonly explicitUrlTheaterId?: string
  readonly serverOrigin?: string
  readonly loadMonitorHtml?: () => string
}

const READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
} as const

const APPEND_ONLY_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
} as const

function resolveTargetEngine(
  options: TheaterMcpOptions,
  requestedTheaterId?: string,
): TheaterEngine {
  if (options.registry !== undefined) {
    return options.registry.resolveForDirector(requestedTheaterId, options.explicitUrlTheaterId)
  }
  if (options.engine !== undefined) {
    return options.engine
  }
  throw new Error('No theater engine or registry configured')
}

function tryResolveMonitorEngine(
  options: TheaterMcpOptions,
  requestedTheaterId?: string,
): TheaterEngine | null {
  const explicit = requestedTheaterId?.trim()
  if (options.registry !== undefined) {
    if (explicit) {
      if (!IDENTIFIER_PATTERN.test(explicit)) {
        throw new Error(`Invalid theaterId ${JSON.stringify(explicit)}`)
      }
      const existing = options.registry.peek(explicit)
      if (existing === null) {
        const known = options.registry.listTheaters().map(t => t.id).join(', ') || '(none)'
        throw new Error(`Theater ${JSON.stringify(explicit)} not found; existing: ${known}`)
      }
      return existing
    }
    if (options.explicitUrlTheaterId) {
      return options.registry.peek(options.explicitUrlTheaterId) ?? options.registry.get(options.explicitUrlTheaterId)
    }
    const activeId = options.registry.getActiveTheaterId()
    return activeId !== null ? options.registry.peek(activeId) : null
  }
  return options.engine ?? null
}

function okText(text: string): CallToolResult {
  return { content: [{ type: 'text', text }] }
}

function errText(text: string): CallToolResult {
  return { isError: true, content: [{ type: 'text', text }] }
}

function runTool(fn: () => string): CallToolResult {
  try {
    return okText(fn())
  } catch (err) {
    return errText(err instanceof Error ? err.message : String(err))
  }
}

/**
 * Register Character domain tools on an MCP Server.
 * Character tools intentionally omit any `actor` parameter; authoritative identity
 * is committed in `PostToolUse` via the host's unforgeable `conversationId`.
 */
function registerCharacterTools(server: McpServer): void {
  server.registerTool(
    'think',
    {
      description: '记录只有你自己知道的内心想法、动机推演与计划。调用此工具不会结束当前行动拍，你可以接着说话、行动或探查。',
      annotations: APPEND_ONLY_ANNOTATIONS,
      inputSchema: {
        thought: z.string().trim().min(1).describe('以第一人称写下你的内心想法或盘算。'),
      },
    },
    () => okText('（已记录内心思考，可继续行动）'),
  )

  server.registerTool(
    'speak',
    {
      description: '向他人或周围说出一段话。你可以可选地指明意图说话对象（target），但谁实际听到由世界环境决定。调用后本拍立即结束，等待世界响应。',
      annotations: APPEND_ONLY_ANNOTATIONS,
      inputSchema: {
        target: z.string().trim().min(1).optional().describe('可选：你意图对话的对象名称或角色 ID。'),
        content: z.string().trim().min(1).describe('你说出的具体话语（可附带语气或神态）。'),
      },
    },
    () => okText('（已提交，等待世界响应）'),
  )

  server.registerTool(
    'act',
    {
      description: '描述你在当前场景中尝试做出的具体行动（仅描述尝试与动作，不要替他人或环境决定结果）。调用后本拍立即结束，等待世界裁定。',
      annotations: APPEND_ONLY_ANNOTATIONS,
      inputSchema: {
        content: z.string().trim().min(1).describe('你尝试采取的具体动作与意图。'),
      },
    },
    () => okText('（已提交，等待世界响应）'),
  )

  server.registerTool(
    'perceive',
    {
      description: '主动观察环境细节、留意异常动静，或回忆与当下相关的记忆。调用后本拍立即结束，等待世界反馈感知结果。',
      annotations: APPEND_ONLY_ANNOTATIONS,
      inputSchema: {
        content: z.string().trim().min(1).describe('你想观察的对象、方式或想回忆确认的问题。'),
      },
    },
    () => okText('（已提交，等待世界响应）'),
  )
}

function registerDirectorTools(
  server: McpServer,
  options: TheaterMcpOptions,
): void {
  const theaterIdSchema = z
    .string()
    .trim()
    .min(1)
    .optional()
    .describe('可选：目标剧场 ID；单场次运行时可省略（默认当前活跃剧场），仅在多场次并发或切换历史场次时填写。')

  server.registerTool(
    'theater_new',
    {
      description: '开启一场全新的独立剧场演出，返回服务端生成的 theaterId 并将其设为当前活跃剧场。',
      annotations: APPEND_ONLY_ANNOTATIONS,
      inputSchema: {
        title: z.string().trim().min(1).optional().describe('可选：本场演出的简短标题或场景名（便于在监视器与列表中区分）。'),
      },
    },
    ({ title }) => runTool(() => {
      if (options.registry === undefined) {
        throw new Error('Multi-performance registry is not enabled on this server instance')
      }
      const created = options.registry.createTheater(title === undefined ? {} : { title })
      return JSON.stringify({
        theaterId: created.theaterId,
        title: created.getTitle(),
      })
    }),
  )

  server.registerTool(
    'theater_list',
    {
      description: '列出服务端已存在的全部剧场场次（含标题、角色数、事件数与最近更新时间），并标明当前活跃剧场。',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {},
    },
    () => runTool(() => {
      const theaters = options.registry
        ? options.registry.listTheaters()
        : (options.engine
            ? [{
                id: options.engine.theaterId,
                title: options.engine.getTitle(),
                actorCount: options.engine.getActorCount(),
                eventCount: options.engine.getEvents().length,
                updatedAt: options.engine.getLastUpdatedAt(),
              }]
            : [])
      const activeTheaterId = options.registry
        ? options.registry.getActiveTheaterId()
        : (options.engine?.theaterId ?? null)
      return JSON.stringify({ activeTheaterId, theaters }, null, 2)
    }),
  )

  server.registerTool(
    'theater_spawn',
    {
      description: '登记一个即将创建的剧场角色（全局单槽串行：调用成功后立即调用 invoke_subagent 启动预置角色 Agent 或通用 theater-character，SessionStart 会自动绑定身份并在传入 persona 时注入设定）。',
      annotations: APPEND_ONLY_ANNOTATIONS,
      inputSchema: {
        theaterId: theaterIdSchema,
        actor: z.string().trim().min(1).describe('角色唯一 ID（仅限字母、数字、下划线或连字符，如 alice、bob）。'),
        persona: z
          .string()
          .optional()
          .describe('可选：角色人设或本场临时补充设定。启动通用 theater-character 时应填写完整人设；启动已内置人设的预置角色 Agent 时可省略，或仅填本场剧情补充。'),
        allowedTools: z
          .array(z.enum(CHARACTER_TOOL_NAMES))
          .min(1)
          .optional()
          .describe(`可选：限制该角色可用的工具子集，默认全部启用（${CHARACTER_TOOL_NAMES.join(', ')}）。`),
      },
    },
    ({ theaterId, actor, persona, allowedTools }) => runTool(() => {
      const target = resolveTargetEngine(options, theaterId)
      const spawnInput = {
        actor,
        ...persona === undefined ? {} : { persona },
        ...allowedTools === undefined ? {} : { allowedTools },
      }
      const queued = options.registry !== undefined
        ? options.registry.queueSpawn(target.theaterId, spawnInput)
        : target.queueSpawn(spawnInput)
      const mode = queued.persona === '' ? '预置角色 Agent' : '已附带人设/补充设定'
      return `已在剧场 [${target.theaterId}] 登记待创建角色 ${queued.actor}（${mode}；工具：${queued.allowedTools.join(', ')}），请立即串行调用 invoke_subagent 启动对应角色子代理。`
    }),
  )

  server.registerTool(
    'theater_forward',
    {
      description: '零复读原样放行：通过短引用 ref（如 alice:t1:2），将某位角色的原始产出原样投递给你仲裁出的受众列表（禁止转发 think）。受众会在下次唤醒时通过 PreInvocation 收到。',
      annotations: APPEND_ONLY_ANNOTATIONS,
      inputSchema: {
        theaterId: theaterIdSchema,
        ref: z.string().trim().min(1).describe('要原样转发的角色产出条目引用 ID（格式如 alice:t1:2）。'),
        to: z.array(z.string().trim().min(1)).min(1).describe('能够原样感知到该条目的目标角色 ID 列表（不要求全员覆盖）。'),
      },
    },
    ({ theaterId, ref, to }) => runTool(() => {
      const target = resolveTargetEngine(options, theaterId)
      const res = target.forward(ref, to)
      return `已在剧场 [${target.theaterId}] 安排将 ${res.ref} 原样转发给 [${res.to.join(', ')}]。`
    }),
  )

  server.registerTool(
    'theater_deliver',
    {
      description: '向指定角色定向投递世界环境描写、差异化偷听视角、perceive 探查结果，或对越界/脱轨行为发出警告。请先等待本工具结算后再 send_message 唤醒目标角色。',
      annotations: APPEND_ONLY_ANNOTATIONS,
      inputSchema: {
        theaterId: theaterIdSchema,
        to: z.array(z.string().trim().min(1)).min(1).describe('接收该消息的目标角色 ID 列表。'),
        content: z.string().trim().min(1).describe('投递给目标角色的内容。'),
        kind: z
          .enum(DELIVERY_KINDS)
          .optional()
          .describe('可选消息类别：world（默认世界描写）、perception（探查/回忆结果）、warning（监督警告）。'),
      },
    },
    ({ theaterId, to, content, kind }) => runTool(() => {
      const target = resolveTargetEngine(options, theaterId)
      const res = target.deliver(to, content, kind)
      return `已在剧场 [${target.theaterId}] 向 [${res.to.join(', ')}] 投递 ${res.kind} 消息。`
    }),
  )

  server.registerTool(
    'theater_inspect',
    {
      description: '只读 Pull 原语：查看指定角色的人设档案、允许工具与近期完整历史（含其收到过的可见消息与产出，不含模型原生 CoT）。',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        theaterId: theaterIdSchema,
        actor: z.string().trim().min(1).describe('要查看的角色 ID。'),
        limit: z.number().int().min(1).max(100).optional().describe('可选：最多展示最近多少拍，默认 10。'),
      },
    },
    ({ theaterId, actor, limit }) => runTool(() => {
      const target = resolveTargetEngine(options, theaterId)
      return target.inspect(actor, limit)
    }),
  )

  server.registerTool(
    'theater_state',
    {
      description: '查看剧场全局状态：标题、Director 会话 ID、角色花名册、会话绑定、待投递 inbox 与产出计数。',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        theaterId: theaterIdSchema,
      },
    },
    ({ theaterId }) => runTool(() => {
      const target = resolveTargetEngine(options, theaterId)
      return JSON.stringify(target.getStateSnapshot(), null, 2)
    }),
  )
}

function buildMonitorPayload(
  options: TheaterMcpOptions,
  requestedTheaterId?: string,
  afterIndex = 0,
): { readonly payload: Record<string, unknown>; readonly actorCount: number } {
  const targetEngine = tryResolveMonitorEngine(options, requestedTheaterId)
  const theaters = options.registry
    ? options.registry.listTheaters()
    : (targetEngine
        ? [{
            id: targetEngine.theaterId,
            title: targetEngine.getTitle(),
            actorCount: targetEngine.getActorCount(),
            eventCount: targetEngine.getEvents().length,
            updatedAt: targetEngine.getLastUpdatedAt(),
          }]
        : [])

  if (targetEngine === null) {
    return {
      actorCount: 0,
      payload: {
        theaterId: '',
        theaters,
        totalEvents: 0,
        startIndex: 0,
        events: [],
        runtime: { actorStatuses: {}, recentEvents: [] },
        ...(options.serverOrigin ? { serverOrigin: options.serverOrigin } : {}),
      },
    }
  }

  const allEvents = targetEngine.getEvents()
  const safeStart = Math.max(0, Math.min(allEvents.length, Math.floor(afterIndex)))
  return {
    actorCount: targetEngine.getActorCount(),
    payload: {
      theaterId: targetEngine.theaterId,
      theaters,
      totalEvents: allEvents.length,
      startIndex: safeStart,
      events: allEvents.slice(safeStart),
      runtime: targetEngine.getRuntimeSnapshot(),
      ...(options.serverOrigin ? { serverOrigin: options.serverOrigin } : {}),
    },
  }
}

function registerDirectorMonitorApp(server: McpServer, options: TheaterMcpOptions): void {
  const htmlLoader = options.loadMonitorHtml ?? loadMonitorHtml
  const resourceMeta: Record<string, unknown> = {
    ui: {
      prefersBorder: false,
      ...(options.serverOrigin ? { csp: { connectDomains: [options.serverOrigin] } } : {}),
    },
  }

  server.registerResource(
    'theater-monitor-app',
    MONITOR_APP_URI,
    {
      title: 'Agents Theater Monitor',
      description: 'Read-only live stage feed, character POV visibility inspector, and event replay UI for Agents Theater.',
      mimeType: MONITOR_APP_MIME,
      _meta: resourceMeta,
    },
    () => ({
      contents: [
        {
          uri: MONITOR_APP_URI,
          mimeType: MONITOR_APP_MIME,
          text: htmlLoader(),
          _meta: resourceMeta,
        },
      ],
    }),
  )

  server.registerTool(
    'theater_open_monitor',
    {
      title: 'Theater Monitor',
      description: '打开实时剧场观演与状态监视面板（在 Antigravity 侧栏以 MCP App 渲染，展示主舞台流、角色内心独白、待消费 inbox、受众可见性与事件回放）。',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        theaterId: z.string().trim().min(1).optional().describe('可选：要监视的剧场 ID，默认当前活跃剧场。'),
      },
      _meta: {
        ui: { resourceUri: MONITOR_APP_URI },
        'com.google.antigravity/ui': {
          entrypoints: [{ type: 'aux_pane', title: 'Theater Monitor' }],
        },
      },
    },
    ({ theaterId }) => {
      try {
        const target = tryResolveMonitorEngine(options, theaterId)
        const totalEvents = target?.getEvents().length ?? 0
        // Cap initial trajectory payload to last 200 events to stay well under the 1 MiB trajectory cap;
        // full history is loaded on demand by the app via theater_app_snapshot or HTTP API.
        const initialStart = Math.max(0, totalEvents - 200)
        const { payload, actorCount } = buildMonitorPayload(options, target?.theaterId ?? theaterId, initialStart)
        const activeId = String(payload.theaterId)
        const originHint = options.serverOrigin
          ? `（浏览器也可访问 ${options.serverOrigin}/${activeId ? `?theater=${encodeURIComponent(activeId)}` : ''}）`
          : ''
        const text = activeId
          ? `已打开剧场监视器 [${activeId}]：${actorCount} 位角色，共 ${String(payload.totalEvents)} 条事件${originHint}。`
          : `已打开剧场监视器（当前尚无活跃剧场，调用 theater_new 开场后将自动刷新）${originHint}。`
        return {
          content: [{ type: 'text', text }],
          structuredContent: payload,
        }
      } catch (err) {
        return errText(err instanceof Error ? err.message : String(err))
      }
    },
  )

  server.registerTool(
    'theater_app_snapshot',
    {
      title: 'Theater Monitor Snapshot (App Only)',
      description: 'Internal read-only snapshot/incremental event fetch for the Theater Monitor MCP App.',
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        theaterId: z.string().trim().min(1).optional(),
        afterIndex: z.number().int().min(0).optional(),
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
    ({ theaterId, afterIndex }) => {
      try {
        const { payload } = buildMonitorPayload(options, theaterId, afterIndex ?? 0)
        return {
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          structuredContent: payload,
        }
      } catch (err) {
        return errText(err instanceof Error ? err.message : String(err))
      }
    },
  )
}

/** Construct a role-scoped official MCP SDK server. */
export function createTheaterMcpServer(
  role: McpRole,
  options: TheaterMcpOptions = {},
): McpServer {
  const server = new McpServer({
    name: `agents-theater-mcp-${role}`,
    version: '0.1.0',
  })

  if (role === 'character' || role === 'all') {
    registerCharacterTools(server)
  }
  if (role === 'director' || role === 'all') {
    registerDirectorTools(server, options)
    registerDirectorMonitorApp(server, options)
  }

  return server
}
