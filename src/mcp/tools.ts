import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { z } from 'zod'
import { findPresetCard } from '../core/cast.js'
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
  readonly castDirs?: readonly string[]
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
      description: [
        '记录只有你自己知晓的内心独白、情绪波动、体感、猜疑、动机推演与私下盘算（完全不可被场上任何人看见或听见）。',
        '',
        '生命周期：',
        '- 调用此工具不会结束当前行动拍；你可以先调用 think，再在同一拍或下一步发出 speak、act、perceive 或 recall。',
        '',
        '规则：',
        '1. 所有旁人无法直接观察到的心理活动（恐惧、强压怒火、犹豫、暗中戒备、蓄势待发、对他人意图的揣测）一律只写在这里，严禁泄露进 speak 或 act。',
        '2. 保持第一人称沉浸视角；不要提及规则、工具、系统或导演概念。',
      ].join('\n'),
      annotations: APPEND_ONLY_ANNOTATIONS,
      inputSchema: {
        thought: z.string().trim().min(1).describe('第一人称内心想法、情绪感受或私下战术盘算（仅自己可见）。'),
      },
    },
    () => okText('（已记录内心思考，可继续行动）'),
  )

  server.registerTool(
    'speak',
    {
      description: [
        '向指定对象或周围说出一段话。话语能否被某人听清（或被风声/距离遮蔽为残缺片段）由世界环境裁定。',
        '',
        '生命周期：',
        '- 调用后本拍立即结束，交由世界结算传播范围与各方反应。',
        '',
        '规则：',
        '1. 只写实际说出口的台词；必要时仅可附极简、可听见的发声提示（音量/语气/语速，如「（低声、沙哑）」「（语速发紧）」）。',
        '2. 严禁在 speak 中夹带心理描写、内在感受、情绪原因或长段肢体动作旁白（内心感受放 think，肉眼可见动作放 act）。',
        '   - 反例：（胸口像被扼住一样，强撑着压下怒火说道）"你在开什么玩笑？"',
        '   - 正例：（声音发僵）"你在开什么玩笑？"（将胸口发紧与压抑怒火写入 think）',
        '3. 严禁替他人接话、决定他人是否听信，或自行推进多拍对话。',
      ].join('\n'),
      annotations: APPEND_ONLY_ANNOTATIONS,
      inputSchema: {
        target: z.string().trim().min(1).optional().describe('可选：你意图对话的对象名称或角色 ID（仅表达说话朝向，不保证私密性，实际谁听到由世界裁定）。'),
        content: z.string().trim().min(1).describe('实际说出口的台词（最多附极简可听见的语气/音量提示；严禁夹带心理描写或长段动作旁白）。'),
      },
    },
    () => okText('（已提交，等待世界响应）'),
  )

  server.registerTool(
    'act',
    {
      description: [
        '做出旁人肉眼可见（或直接可听见）的客观动作、站位移动、手势或外在神态变化。',
        '',
        '生命周期：',
        '- 调用后本拍立即结束，交由世界裁定物理后果并推进局势。',
        '',
        '规则：',
        '1. 只写旁观者在现场能够直接观察到的客观动作、姿态、视线落点与外在神态。',
        '2. 严禁夹带内心盘算、情绪原因、隐藏动机或条件式后续意图（这些一律放进 think）。',
        '   - 反例：右手搭上刀柄，心里盘算着只要对方一有异动就立刻暴起斩杀。',
        '   - 正例：停住脚步，目光钉在对方胸前的布条上，右手缓缓按上腰间刀柄。',
        '3. 只描述你「尝试」做出的动作本身；严禁替他人或环境决定结果（如不要写「一把将对方制服」「成功躲过攻击」「让对方吓得后退」）。',
      ].join('\n'),
      annotations: APPEND_ONLY_ANNOTATIONS,
      inputSchema: {
        content: z.string().trim().min(1).describe('旁人肉眼可见的客观动作、姿态或外在神态尝试（严禁夹带内心盘算、隐藏意图或越权结果）。'),
      },
    },
    () => okText('（已提交，等待世界响应）'),
  )

  server.registerTool(
    'perceive',
    {
      description: [
        '低成本信息求证：主动观察当前场景中尚未明确或被遮蔽的外在细节（人物微表情、被遮住的手部/伤口、距离站位、风声中的残缺低语、武器戒备或远处异动）。',
        '',
        '生命周期（不消耗先手）：',
        '- 调用后本拍会短暂停顿，由世界私下反馈你实际观察到的客观线索；结算完成后世界会优先立刻把行动权交还给你，让你基于新信息继续 speak 或 act，不会跳过你的回合或让你白白错失出手机会。',
        '',
        '何时使用：',
        '- 场景描写刻意留白、视线受阻、风声嘈杂听不清，或你在做出关键决策前需要确认眼前细节时，优先调用 perceive，严禁凭空编造未感知的事实。',
        '- 注意：perceive 发生在物理现场（如回头打量、眯眼细看、凑近侧耳），旁人是否察觉你的观察举动由世界裁定（但你观察背后的内心疑问绝不会外泄）。',
        '- 若只需检索自己脑中的过往经历、常识或前情设定，请改用纯私密的 recall。',
      ].join('\n'),
      annotations: APPEND_ONLY_ANNOTATIONS,
      inputSchema: {
        content: z.string().trim().min(1).describe('以角色视角说明想观察的对象、方向、想确认的细节，以及观察方式有多隐蔽或明显（如「不动声色地用余光扫过对方吊带」「停步回头细看后方几人的神色」）。'),
      },
    },
    () => okText('（已提交观察请求，世界反馈结果后会优先立刻归还你的行动权）'),
  )

  server.registerTool(
    'recall',
    {
      description: [
        '低成本、完全私密的内心检索：回忆过往经历、人物渊源、战术部署、地形常识或人设中未写明的前情设定。',
        '',
        '生命周期（不消耗先手）：',
        '- 调用后本拍会短暂停顿，由世界依据你的真实记忆边界私下反馈回忆结果；结算完成后世界会优先立刻把行动权交还给你继续 speak 或 act，不会跳过你的回合或浪费出手机会。',
        '',
        '私密性与何时使用：',
        '- 纯内心记忆检索，绝不会暴露给场上任何其他角色，也不会被旁人察觉。',
        '- 当你不确定自己是否记得某段细节、前情简报内容、场地构造或自身能力边界时，直接调用 recall 求证，严禁自行脑补设定。',
        '- 若要查看眼前正在发生的环境或他人外在状态，请改用 perceive。',
      ].join('\n'),
      annotations: APPEND_ONLY_ANNOTATIONS,
      inputSchema: {
        content: z.string().trim().min(1).describe('以角色视角说明想回忆的事件、过往细节、常识或需要确认的记忆问题。'),
      },
    },
    () => okText('（已提交回忆请求，世界反馈结果后会优先立刻归还你的行动权）'),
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
      description: [
        '开启一场全新的独立剧场演出，由服务端生成唯一 theaterId 并自动设为当前活跃场次。',
        '',
        '何时使用：',
        '- 每次开新戏前最先调用一次（早于 theater_spawn 与 theater_deliver）。',
        '- 单场次推进时，后续所有导演工具默认命中此活跃场次，无需重复传入 theaterId；仅在续演旧场次（先查 theater_list）或多场次并发时才显式填写 theaterId。',
      ].join('\n'),
      annotations: APPEND_ONLY_ANNOTATIONS,
      inputSchema: {
        title: z.string().trim().min(1).optional().describe('可选：本场演出的简短标题或场景名（便于在监视面板与 theater_list 中辨识）。'),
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
      description: [
        '只读列出服务端全部已持久化的剧场场次（含 ID、标题、角色数、事件数与最近更新时间），并标明当前活跃场次。',
        '',
        '何时使用：',
        '- 需要续演历史场次、核对场次 ID 或查看是否存在并发演出时调用；只读操作，不会改变当前 Director 绑定。',
      ].join('\n'),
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
      description: [
        '在服务端全局单槽中登记一位即将创建的角色，准备与下一次 invoke_subagent 启动的子代理绑定。若命中预置角色卡，服务端会把完整角色卡返回给你作为防 OOC 监督基准，且不会重复注入给角色子代理。',
        '',
        '严格串行协议（必须遵守）：',
        '1. 每次只调用一次 theater_spawn 登记单个角色；',
        '2. 可在同一拍顺带调用 theater_deliver 预投递该角色的开场 world 描写；',
        '3. 必须等待本调用结算返回后，再单独调用一次 invoke_subagent 启动该角色子代理；',
        '4. 严禁并行创建多位角色（全局单槽会直接拒绝重叠登记；若遗弃未认领，槽位 120 秒后自动过期）。',
        '',
        '参数选择：',
        '- 启动预置角色包中的角色（如 aot-reiner、fz-artoria、sc-madoka）时：务必传入 agent: "<预置角色名>"，persona 留空（或仅填本场临时补充设定）。',
        '- 启动通用 theater-character 时：省略 agent，在 persona 中填写完整人设。',
      ].join('\n'),
      annotations: APPEND_ONLY_ANNOTATIONS,
      inputSchema: {
        theaterId: theaterIdSchema,
        actor: z.string().trim().min(1).describe('角色唯一 ID（仅限字母、数字、下划线或连字符，如 reiner、artoria、alice）。'),
        agent: z
          .string()
          .trim()
          .min(1)
          .optional()
          .describe('可选：即将启动的预置角色子代理名（如 aot-reiner、fz-artoria、sc-madoka）；传入后服务端自动加载角色卡返回给 Director 供监督。'),
        persona: z
          .string()
          .optional()
          .describe('可选：角色人设或本场临时补充设定。通用 theater-character 必填完整人设；预置角色可省略或仅填临时补充。'),
        allowedTools: z
          .array(z.enum(CHARACTER_TOOL_NAMES))
          .min(1)
          .optional()
          .describe(`可选：限制该角色可用的工具子集，默认全部启用（${CHARACTER_TOOL_NAMES.join(', ')}）。`),
      },
    },
    ({ theaterId, actor, agent, persona, allowedTools }) => runTool(() => {
      const target = resolveTargetEngine(options, theaterId)
      const lookupName = agent ?? actor
      const loadedCard = findPresetCard(lookupName, options.castDirs)
      const resolvedAgent = loadedCard?.agent ?? agent
      const spawnInput = {
        actor,
        ...(resolvedAgent !== undefined ? { agent: resolvedAgent } : {}),
        ...(loadedCard !== null ? { card: loadedCard.content } : {}),
        ...(persona !== undefined ? { persona } : {}),
        ...(allowedTools !== undefined ? { allowedTools } : {}),
      }
      const queued = options.registry !== undefined
        ? options.registry.queueSpawn(target.theaterId, spawnInput)
        : target.queueSpawn(spawnInput)
      const mode = queued.persona === '' ? '预置角色 Agent' : '已附带人设/补充设定'
      const baseMsg = `已在剧场 [${target.theaterId}] 登记待创建角色 ${queued.actor}（${mode}；工具：${queued.allowedTools.join(', ')}），请立即串行调用 invoke_subagent 启动对应角色子代理。`
      if (loadedCard !== null) {
        return `${baseMsg}\n\n[已加载预置角色卡: ${loadedCard.agent}（来自 ${loadedCard.pack}，仅供 Director 监督人设，不重复注入角色）]\n${loadedCard.content}`
      }
      if (agent !== undefined) {
        return `${baseMsg}\n\n（提示：未在插件目录中找到预置角色卡 ${JSON.stringify(agent)}，如需核对人设可用 read_file 读取或通过 persona 补充监督基准。）`
      }
      return baseMsg
    }),
  )

  server.registerTool(
    'theater_forward',
    {
      description: [
        '零复读原样放行：按短引用 ref（如 alice:t1:2），将角色已结算的 speak 或 act 原始产出原样投递给仲裁出的受众列表。返回值会同时列出「已接受投递」与「未接受投递」角色，便于核查是否漏投递。',
        '',
        '适用场景：',
        '- 产出事实合理、贴合角色卡性格、严守输出边界（无心理泄露），且目标受众按距离与环境能够完整看清/听清原内容。',
        '- 支持仅转发给部分近距受众；对远处或被遮蔽的在场角色，可配合 theater_deliver(kind: "world") 另行投递残缺词句或宏观剪影。',
        '',
        '禁止场景：',
        '1. 系统硬禁止原样转发 think、perceive 与 recall（调用必报错）：perceive/recall 须用 theater_deliver(kind: "perception") 私下回复当事人并立刻唤醒之；perceive 若有可观测外在表现，另用 theater_deliver(kind: "world") 描写给旁观者。',
        '2. 若产出含越权裁定、凭空脑补、speak/act 夹带内心戏或实质 OOC，严禁转发，改用 theater_deliver(kind: "warning") 驳回重演。',
        '',
        '调用顺序：务必等待本工具结算返回后，再调用 send_message 唤醒目标角色。',
      ].join('\n'),
      annotations: APPEND_ONLY_ANNOTATIONS,
      inputSchema: {
        theaterId: theaterIdSchema,
        ref: z.string().trim().min(1).describe('要原样转发的 speak 或 act 条目引用 ID（格式如 reiner:t1:2，取自系统推送的本拍产出）。'),
        to: z.array(z.string().trim().min(1)).min(1).describe('能够清晰且原样感知该条目的目标角色 ID 列表（不必包含全员）。'),
      },
    },
    ({ theaterId, ref, to }) => runTool(() => {
      const target = resolveTargetEngine(options, theaterId)
      const res = target.forward(ref, to)
      const notDeliveredText = res.notDelivered.length > 0 ? `[${res.notDelivered.join(', ')}]` : '无'
      return `已在剧场 [${target.theaterId}] 安排将 ${res.ref} 原样转发。\n已接受投递：[${res.to.join(', ')}]\n未接受投递（不含产出者 ${res.actor}）：${notDeliveredText}`
    }),
  )

  server.registerTool(
    'theater_deliver',
    {
      description: [
        '向指定角色的私密收件箱定向投递导演消息（角色下次唤醒时由 Hook 自动注入）。返回值会列出「已接受投递」与「未接受投递」名单，便于核查漏投递。',
        '',
        '三种 kind 的职责边界：',
        '- world（默认）：开场环境描写、动作的物理/环境后果结算、差异化距离/视角的展示性重写（不改事实），或角色 perceive 产生的可观测外在举动。',
        '- perception：私下回复当事人的 perceive 观察结果或 recall 回忆结果（仅发给当事人）。',
        '- warning：驳回违规拍次并要求重演（仅发给当事人，绝不广播给他人）。',
        '',
        '必须遵守的裁定红线：',
        '1. 【World 严禁代演后续动作】world 只能结算角色「已声明动作」的直接客观物理/环境后果，严禁替任何角色追加未声明的移动、攻击、扑抓、台词或战术决策。',
        '   - 反例（角色只声明「压低重心、咬破指节变身」）："金色雷光劈落，铠之巨人现形并低吼着挥掌朝艾伦扑抓而来。"',
        '   - 正例："金色雷光轰然劈落，狂风与滚烫蒸汽席卷墙顶，碎石烟尘中铠之巨人庞大的身躯已现形于墙沿。"（停在状态落定处，随后把行动权交还角色自行决定下一步）。',
        '2. 【信息留白与硬盲区】开场与常规 world 只给当前距离/视线下的粗略轮廓与显性动静，不要一次性喂全微表情、遮蔽下的伤口/手势或强风残缺低语，刻意留出需角色主动 perceive/recall 才可确认的真实盲区。',
        '3. 【投影保真与不改事实】展示性重写不得篡改角色决定与立场；听得清的受众须收到影响判断的具体原话、条件、承诺或威胁（不缩水成空泛摘要）；远距/受遮蔽者只收到真实的残缺词句或可见姿态。',
        '4. 【perception 纯事实 + 立刻归还行动权】只返回客观线索、记忆事实或真实不确定性，绝不附带策略提示或行动建议；结算后优先立刻再次唤醒该当事人，切勿跳过其回合。',
        '5. 【warning 坚决驳回】对越权裁定、凭空脑补、speak/act 夹带心理活动或实质 OOC 必须驳回重演，不得放行或替其硬圆。',
        '6. 【幕后元认知隐身】绝不在任何投递中泄露角色卡原文、OOC 标签或作者意图，也绝不替角色决定情绪反应或被说服。',
        '',
        '调用顺序：务必等待本工具结算返回后，再调用 send_message 唤醒目标角色。',
      ].join('\n'),
      annotations: APPEND_ONLY_ANNOTATIONS,
      inputSchema: {
        theaterId: theaterIdSchema,
        to: z.array(z.string().trim().min(1)).min(1).describe('接收该消息的目标角色 ID 列表（perception 与 warning 通常只填当事人）。'),
        content: z.string().trim().min(1).describe('投递给目标角色的正文内容（严禁泄露角色卡原文或代演未声明动作）。'),
        kind: z
          .enum(DELIVERY_KINDS)
          .optional()
          .describe('消息类别：world（默认：环境/后果/视角呈现）、perception（私下反馈观察或回忆结果）、warning（仅发给当事人的驳回与纠偏指令）。'),
      },
    },
    ({ theaterId, to, content, kind }) => runTool(() => {
      const target = resolveTargetEngine(options, theaterId)
      const res = target.deliver(to, content, kind)
      const notDeliveredText = res.notDelivered.length > 0 ? `[${res.notDelivered.join(', ')}]` : '无'
      return `已在剧场 [${target.theaterId}] 投递 ${res.kind} 消息。\n已接受投递：[${res.to.join(', ')}]\n未接受投递：${notDeliveredText}`
    }),
  )

  server.registerTool(
    'theater_inspect',
    {
      description: [
        '只读查看单个角色的完整监督档案：已加载的角色卡/补充设定、允许工具列表，以及近期已结算拍次的完整输入与产出（不含模型原生 CoT）。',
        '',
        '何时使用：',
        '- 仲裁精细的 recall 记忆边界、核对角色先前具体台词与已感知信息，或复核 OOC 判定依据时调用。',
      ].join('\n'),
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        theaterId: theaterIdSchema,
        actor: z.string().trim().min(1).describe('要查阅的角色 ID。'),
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
      description: [
        '只读查看目标剧场的全局运行快照：标题、Director 会话 ID、全部角色花名册与会话绑定、各角色待消费 inbox 数量、pendingSpawn 状态及产出计数。',
        '',
        '何时使用：',
        '- 核对已登记角色 ID、确认哪些角色收件箱仍有未读投递待唤醒、排查单槽 pendingSpawn 状态，或暂停后恢复全局掌控。',
      ].join('\n'),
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
      description: [
        '在 Antigravity 侧栏以 MCP App 打开实时只读剧场监视面板（展示主舞台流、私密 think/perceive/recall 标记、角色视角过滤、待消费 inbox 状态与事件回放）。',
        '',
        '何时使用：',
        '- 用户希望实时观演/调试状态，或新开剧场后需要打开侧栏面板时调用；纯只读工具，不影响剧场运行状态。',
      ].join('\n'),
      annotations: READ_ONLY_ANNOTATIONS,
      inputSchema: {
        theaterId: z.string().trim().min(1).optional().describe('可选：要监视的剧场 ID；单场次运行时可省略，默认当前活跃剧场。'),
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
