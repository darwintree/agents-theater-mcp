import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import type { TheaterEngine } from '../core/engine.js'
import { CHARACTER_TOOL_NAMES, DELIVERY_KINDS } from '../core/types.js'

export type McpRole = 'director' | 'character' | 'all'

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
      inputSchema: {
        thought: z.string().describe('以第一人称写下你的内心想法或盘算。'),
      },
    },
    () => okText('（已记录内心思考，可继续行动）'),
  )

  server.registerTool(
    'speak',
    {
      description: '向他人或周围说出一段话。你可以可选地指明意图说话对象（target），但谁实际听到由世界环境决定。调用后本拍立即结束，等待世界响应。',
      inputSchema: {
        target: z.string().optional().describe('可选：你意图对话的对象名称或角色 ID。'),
        content: z.string().describe('你说出的具体话语（可附带语气或神态）。'),
      },
    },
    () => okText('（已提交，等待世界响应）'),
  )

  server.registerTool(
    'act',
    {
      description: '描述你在当前场景中尝试做出的具体行动（仅描述尝试与动作，不要替他人或环境决定结果）。调用后本拍立即结束，等待世界裁定。',
      inputSchema: {
        content: z.string().describe('你尝试采取的具体动作与意图。'),
      },
    },
    () => okText('（已提交，等待世界响应）'),
  )

  server.registerTool(
    'perceive',
    {
      description: '主动观察环境细节、留意异常动静，或回忆与当下相关的记忆。调用后本拍立即结束，等待世界反馈感知结果。',
      inputSchema: {
        content: z.string().describe('你想观察的对象、方式或想回忆确认的问题。'),
      },
    },
    () => okText('（已提交，等待世界响应）'),
  )
}

function registerDirectorTools(server: McpServer, engine: TheaterEngine): void {
  server.registerTool(
    'theater_spawn',
    {
      description: '登记一个即将创建的剧场角色（单槽串行：调用成功后立即调用 invoke_subagent 启动预置角色 Agent 或通用 theater-character，SessionStart 会自动绑定身份并在传入 persona 时注入设定）。',
      inputSchema: {
        actor: z.string().describe('角色唯一 ID（仅限字母、数字、下划线或连字符，如 alice、bob）。'),
        persona: z
          .string()
          .optional()
          .describe('可选：角色人设或本场临时补充设定。启动通用 theater-character 时应填写完整人设；启动已内置人设的预置角色 Agent 时可省略，或仅填本场剧情补充。'),
        allowedTools: z
          .array(z.enum(CHARACTER_TOOL_NAMES))
          .optional()
          .describe(`可选：限制该角色可用的工具子集，默认全部启用（${CHARACTER_TOOL_NAMES.join(', ')}）。`),
      },
    },
    ({ actor, persona, allowedTools }) => runTool(() => {
      const queued = engine.queueSpawn({
        actor,
        ...persona === undefined ? {} : { persona },
        ...allowedTools === undefined ? {} : { allowedTools },
      })
      const mode = queued.persona === '' ? '预置角色 Agent' : '已附带人设/补充设定'
      return `已登记待创建角色 ${queued.actor}（${mode}；工具：${queued.allowedTools.join(', ')}），请立即串行调用 invoke_subagent 启动对应角色子代理。`
    }),
  )

  server.registerTool(
    'theater_forward',
    {
      description: '零复读原样放行：通过短引用 ref（如 alice:t1:2），将某位角色的原始产出原样投递给你仲裁出的受众列表（禁止转发 think）。受众会在下次唤醒时通过 PreInvocation 收到。',
      inputSchema: {
        ref: z.string().describe('要原样转发的角色产出条目引用 ID（格式如 alice:t1:2）。'),
        to: z.array(z.string()).describe('能够原样感知到该条目的目标角色 ID 列表（不要求全员覆盖）。'),
      },
    },
    ({ ref, to }) => runTool(() => {
      const res = engine.forward(ref, to)
      return `已安排将 ${res.ref} 原样转发给 [${res.to.join(', ')}]。`
    }),
  )

  server.registerTool(
    'theater_deliver',
    {
      description: '向指定角色定向投递世界环境描写、差异化偷听视角、perceive 探查结果，或对越界/脱轨行为发出警告。请先等待本工具结算后再 send_message 唤醒目标角色。',
      inputSchema: {
        to: z.array(z.string()).describe('接收该消息的目标角色 ID 列表。'),
        content: z.string().describe('投递给目标角色的内容。'),
        kind: z
          .enum(DELIVERY_KINDS)
          .optional()
          .describe('可选消息类别：world（默认世界描写）、perception（探查/回忆结果）、warning（监督警告）。'),
      },
    },
    ({ to, content, kind }) => runTool(() => {
      const res = engine.deliver(to, content, kind)
      return `已向 [${res.to.join(', ')}] 投递 ${res.kind} 消息。`
    }),
  )

  server.registerTool(
    'theater_inspect',
    {
      description: '只读 Pull 原语：查看指定角色的人设档案、允许工具与近期完整历史（含其收到过的可见消息与产出，不含模型原生 CoT）。',
      inputSchema: {
        actor: z.string().describe('要查看的角色 ID。'),
        limit: z.number().int().optional().describe('可选：最多展示最近多少拍，默认 10。'),
      },
    },
    ({ actor, limit }) => runTool(() => engine.inspect(actor, limit)),
  )

  server.registerTool(
    'theater_state',
    {
      description: '查看当前剧场全局状态：Director 会话 ID、角色花名册、会话绑定、待投递 inbox 与全部历史 ref。',
      inputSchema: {},
    },
    () => runTool(() => JSON.stringify(engine.getStateSnapshot(), null, 2)),
  )

  server.registerTool(
    'theater_bind_actor',
    {
      description: '可选修复原语：在冷恢复或异常场景下，手动将角色 ID 与其 subagent conversationId 绑定。',
      inputSchema: {
        actor: z.string().describe('角色 ID。'),
        conversationId: z.string().describe('目标 subagent 的 conversationId。'),
      },
    },
    ({ actor, conversationId }) => runTool(() => {
      const bound = engine.bindActor(actor, conversationId)
      return `已绑定 ${bound.actor} <-> ${bound.conversationId}`
    }),
  )
}

/** Construct a role-scoped official MCP SDK server bound to one TheaterEngine. */
export function createTheaterMcpServer(engine: TheaterEngine, role: McpRole): McpServer {
  const server = new McpServer({
    name: `agents-theater-mcp-${role}`,
    version: '0.1.0',
  })

  if (role === 'character' || role === 'all') {
    registerCharacterTools(server)
  }
  if (role === 'director' || role === 'all') {
    registerDirectorTools(server, engine)
  }

  return server
}
