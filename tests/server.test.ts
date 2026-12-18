import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import { createTheaterServer } from '../src/server.js'

async function postHook(url: string, body: unknown): Promise<{ status: number; json: any }> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body),
  })
  const text = await res.text()
  return { status: res.status, json: text ? JSON.parse(text) : null }
}

async function connectMcpClient(url: string): Promise<Client> {
  const client = new Client({ name: 'test-client', version: '0.1.0' })
  const transport = new StreamableHTTPClientTransport(new URL(url))
  await client.connect(transport)
  return client
}

describe('Official MCP SDK Streamable HTTP + Hook server integration', () => {
  it('isolates director and character endpoints, passes SDK Client handshake, and survives cold restart', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theater-mcp-http-'))
    let handle = createTheaterServer({ dataDir: tmpDir, port: 0 })
    let { port } = await handle.start()
    let base = `http://127.0.0.1:${port}`

    let charClient: Client | undefined
    let dirClient: Client | undefined

    try {
      // Health check
      const healthRes = await fetch(`${base}/health`)
      assert.equal(healthRes.status, 200)
      assert.equal(((await healthRes.json()) as { ok: boolean }).ok, true)

      // Missing or invalid ?role= fails closed with HTTP 400 (never exposes role=all by default)
      const noRoleRes = await fetch(`${base}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
      })
      assert.equal(noRoleRes.status, 400)

      // Official MCP Client connects to character endpoint
      charClient = await connectMcpClient(`${base}/mcp?role=character&theater=demo`)
      const { tools: charTools } = await charClient.listTools()
      assert.deepEqual(charTools.map(t => t.name), ['think', 'speak', 'act', 'perceive', 'recall'])
      for (const tool of charTools) {
        const props = (tool.inputSchema.properties ?? {}) as Record<string, unknown>
        assert.equal('actor' in props, false)
        assert.equal('theaterId' in props, false)
        assert.equal(tool.annotations?.openWorldHint, false)
        assert.equal(tool.annotations?.destructiveHint, false)
      }

      // Blank character speak content is rejected at schema validation
      const blankSpeak = await charClient.callTool({ name: 'speak', arguments: { content: '   ' } })
      assert.equal(blankSpeak.isError, true)

      // Character endpoint rejects Director tools cleanly
      const forbidden = await charClient.callTool({ name: 'theater_state', arguments: {} })
      assert.equal(forbidden.isError, true)

      // Official MCP Client connects to director endpoint
      dirClient = await connectMcpClient(`${base}/mcp?role=director&theater=demo`)
      const { tools: dirTools } = await dirClient.listTools()
      assert.deepEqual(
        dirTools.map(t => t.name),
        [
          'theater_new',
          'theater_list',
          'theater_spawn',
          'theater_forward',
          'theater_deliver',
          'theater_inspect',
          'theater_state',
          'theater_open_monitor',
          'theater_app_snapshot',
        ],
      )
      const newTool = dirTools.find(t => t.name === 'theater_new')
      const newProps = (newTool?.inputSchema.properties ?? {}) as Record<string, unknown>
      assert.equal('theaterId' in newProps, false, 'theater_new should generate theaterId as tool result, not input')
      for (const readOnlyName of ['theater_list', 'theater_inspect', 'theater_state', 'theater_open_monitor', 'theater_app_snapshot']) {
        const tool = dirTools.find(t => t.name === readOnlyName)
        assert.equal(tool?.annotations?.readOnlyHint, true, `${readOnlyName} should declare readOnlyHint: true`)
        assert.equal(tool?.annotations?.openWorldHint, false)
        assert.equal(tool?.annotations?.destructiveHint, false)
      }
      const openMonitorTool = dirTools.find(t => t.name === 'theater_open_monitor')
      assert.equal((openMonitorTool?._meta?.ui as { resourceUri?: string } | undefined)?.resourceUri, 'ui://theater/monitor.html')
      const appSnapshotTool = dirTools.find(t => t.name === 'theater_app_snapshot')
      assert.deepEqual((appSnapshotTool?._meta?.ui as { visibility?: string[] } | undefined)?.visibility, ['app'])

      // Director spawns Alice and delivers opening scene
      const spawnRes = await dirClient.callTool({
        name: 'theater_spawn',
        arguments: { actor: 'alice', persona: 'Detective Alice' },
      })
      assert.notEqual(spawnRes.isError, true)

      await postHook(`${base}/hook?theater=demo`, {
        hookEventName: 'PostToolUse',
        conversationId: 'dir-1',
        error: '',
        toolCall: { name: 'mcp_theater-director_theater_spawn', args: {} },
      })

      await dirClient.callTool({
        name: 'theater_deliver',
        arguments: { to: ['alice'], kind: 'world', content: 'A locked box sits on the table.' },
      })

      // Alice SessionStart + PreInvocation(0)
      const startHook = await postHook(`${base}/hook?theater=demo`, {
        hookEventName: 'SessionStart',
        conversationId: 'alice-conv',
      })
      assert.match(startHook.json.injectSteps[0].systemMessage.systemMessage, /Detective Alice/)

      const preHook = await postHook(`${base}/hook?theater=demo`, {
        hookEventName: 'PreInvocation',
        conversationId: 'alice-conv',
        invocationNum: 0,
      })
      assert.equal(preHook.json.injectSteps[0].userMessage, 'A locked box sits on the table.')

      // Alice calls speak on character MCP -> PostToolUse -> PostInvocation terminate
      const speakRes = await charClient.callTool({
        name: 'speak',
        arguments: { target: 'bob', content: 'Open the box.' },
      })
      assert.notEqual(speakRes.isError, true)

      await postHook(`${base}/hook?theater=demo`, {
        hookEventName: 'PostToolUse',
        conversationId: 'alice-conv',
        error: '',
        toolCall: { name: 'mcp_theater-char_speak', args: { target: 'bob', content: 'Open the box.' } },
      })
      const postInv = await postHook(`${base}/hook?theater=demo`, {
        hookEventName: 'PostInvocation',
        conversationId: 'alice-conv',
        invocationNum: 0,
      })
      assert.equal(postInv.json.terminationBehavior, 'terminate')

      // Cold restart server on same dataDir
      await charClient.close()
      await dirClient.close()
      charClient = undefined
      dirClient = undefined
      await handle.stop()

      handle = createTheaterServer({ dataDir: tmpDir, port: 0 })
      ;({ port } = await handle.start())
      base = `http://127.0.0.1:${port}`

      // Director still receives Alice's settled turn after server restart
      const dirPush = await postHook(`${base}/hook?theater=demo`, {
        hookEventName: 'PreInvocation',
        conversationId: 'dir-1',
        invocationNum: 0,
      })
      assert.match(dirPush.json.injectSteps[0].systemMessage.systemMessage, /\(alice:t1:1\) speak/)

      // Director reconnects via official SDK Client, spawns bob, and forwards alice:t1:1 after restart
      dirClient = await connectMcpClient(`${base}/mcp?role=director&theater=demo`)
      const spawnBob = await dirClient.callTool({
        name: 'theater_spawn',
        arguments: { actor: 'bob', persona: 'Partner Bob' },
      })
      assert.notEqual(spawnBob.isError, true)
      const fwdRes = await dirClient.callTool({
        name: 'theater_forward',
        arguments: { ref: 'alice:t1:1', to: ['bob'] },
      })
      assert.notEqual(fwdRes.isError, true)
      const fwdText = (fwdRes.content as { text?: string }[])[0]?.text ?? ''
      assert.match(fwdText, /已接受投递：\[bob\]/)
      assert.match(fwdText, /未接受投递（不含产出者 alice）：无/)

      const delRes = await dirClient.callTool({
        name: 'theater_deliver',
        arguments: { to: ['bob'], kind: 'world', content: 'A clock chimes.' },
      })
      assert.notEqual(delRes.isError, true)
      const delText = (delRes.content as { text?: string }[])[0]?.text ?? ''
      assert.match(delText, /已接受投递：\[bob\]/)
      assert.match(delText, /未接受投递：\[alice\]/)
    } finally {
      await charClient?.close()
      await dirClient?.close()
      await handle.stop()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('serves single-file monitor UI, read-only HTTP/SSE APIs, and MCP App resource/tools', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theater-mcp-ui-'))
    const handle = createTheaterServer({ dataDir: tmpDir, port: 0 })
    const { port } = await handle.start()
    const base = `http://127.0.0.1:${port}`
    let dirClient: Client | undefined

    try {
      // 1. GET / serves self-contained monitor HTML
      const pageRes = await fetch(`${base}/`)
      assert.equal(pageRes.status, 200)
      const html = await pageRes.text()
      assert.match(html, /<!doctype html>/i)
      assert.match(html, /Agents Theater Monitor/)

      // 2. Read-only GET /api/theaters/:id/events returns 404 for unknown non-default theater without touching disk
      const missingRes = await fetch(`${base}/api/theaters/nonexistent/events`)
      assert.equal(missingRes.status, 404)
      assert.equal(fs.existsSync(path.join(tmpDir, 'nonexistent')), false)

      // 3. Connect SSE before events arrive and verify live theater_event + runtime_event streaming
      const sseController = new AbortController()
      const sseRes = await fetch(`${base}/api/theaters/live_demo/stream`, { signal: sseController.signal })
      assert.equal(sseRes.status, 200)
      assert.match(sseRes.headers.get('content-type') ?? '', /text\/event-stream/)
      const reader = sseRes.body!.getReader()
      const decoder = new TextDecoder()

      const firstChunk = await reader.read()
      const initialText = decoder.decode(firstChunk.value)
      assert.match(initialText, /event: snapshot/)

      // Emit a real durable event + ephemeral runtime error via MCP & Hook
      dirClient = await connectMcpClient(`${base}/mcp?role=director&theater=live_demo`)
      await dirClient.callTool({
        name: 'theater_spawn',
        arguments: { actor: 'alice', persona: 'Observer Alice' },
      })
      await postHook(`${base}/hook?theater=live_demo`, {
        hookEventName: 'SessionStart',
        conversationId: 'alice-conv',
      })
      await postHook(`${base}/hook?theater=live_demo`, {
        hookEventName: 'PostToolUse',
        conversationId: 'alice-conv',
        error: 'permission timed out',
        toolCall: { name: 'mcp_theater-char_speak', args: { content: 'hi' } },
      })

      let streamed = ''
      for (let i = 0; i < 6 && (!streamed.includes('spawn_queued') || !streamed.includes('permission timed out')); i += 1) {
        const chunk = await reader.read()
        if (chunk.done) break
        streamed += decoder.decode(chunk.value)
      }
      sseController.abort()
      assert.match(streamed, /event: theater_event/)
      assert.match(streamed, /"type":"spawn_queued"/)
      assert.match(streamed, /event: runtime_event/)
      assert.match(streamed, /permission timed out/)

      // 4. Verify GET /api/theaters lists live_demo and GET /api/theaters/live_demo/events returns events + runtime
      const listRes = await fetch(`${base}/api/theaters`)
      const listJson = (await listRes.json()) as { theaters: { id: string }[] }
      assert.ok(listJson.theaters.some(t => t.id === 'live_demo'))

      const evRes = await fetch(`${base}/api/theaters/live_demo/events`)
      const evJson = (await evRes.json()) as {
        events: { type: string }[]
        runtime: { recentEvents: { type: string }[] }
      }
      assert.ok(evJson.events.some(e => e.type === 'spawn_queued'))
      assert.ok(evJson.runtime.recentEvents.some(e => e.type === 'tool_error'))

      // 5. Verify MCP App ui:// resource & tools on director MCP endpoint
      const { resources } = await dirClient.listResources()
      assert.ok(resources.some(r => r.uri === 'ui://theater/monitor.html' && r.mimeType === 'text/html;profile=mcp-app'))
      const readRes = await dirClient.readResource({ uri: 'ui://theater/monitor.html' })
      const content0 = readRes.contents[0]
      assert.ok(content0 && 'text' in content0 && content0.text.includes('Agents Theater Monitor'))

      const openRes = await dirClient.callTool({ name: 'theater_open_monitor', arguments: {} })
      assert.notEqual(openRes.isError, true)
      assert.equal((openRes.structuredContent as { theaterId?: string } | undefined)?.theaterId, 'live_demo')

      const snapRes = await dirClient.callTool({
        name: 'theater_app_snapshot',
        arguments: { theaterId: 'live_demo', afterIndex: 0 },
      })
      assert.notEqual(snapRes.isError, true)
      const snapStructured = snapRes.structuredContent as { events?: unknown[]; state?: unknown } | undefined
      assert.ok((snapStructured?.events?.length ?? 0) >= 2)
      assert.equal('state' in (snapStructured ?? {}), false, 'monitor payload should omit unread state snapshot')
    } finally {
      await dirClient?.close()
      await handle.stop()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('runs multiple isolated performances over shared /mcp and /hook endpoints without ?theater= params', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theater-mcp-multi-http-'))
    let handle = createTheaterServer({ dataDir: tmpDir, port: 0 })
    let { port } = await handle.start()
    let base = `http://127.0.0.1:${port}`
    let dirClient: Client | undefined
    let charClient: Client | undefined

    try {
      dirClient = await connectMcpClient(`${base}/mcp?role=director`)
      charClient = await connectMcpClient(`${base}/mcp?role=character`)

      // Calling theater_spawn before theater_new fails cleanly instead of creating phantom "default"
      const beforeNew = await dirClient.callTool({
        name: 'theater_spawn',
        arguments: { actor: 'alice', persona: 'Too early' },
      })
      assert.equal(beforeNew.isError, true)

      // Create two performances; theaterId is generated and returned in tool result
      const newA = await dirClient.callTool({
        name: 'theater_new',
        arguments: { title: 'Rainy Harbor' },
      })
      assert.notEqual(newA.isError, true)
      const harborId = (JSON.parse(((newA.content as { text?: string }[])[0]?.text) ?? '{}') as { theaterId: string }).theaterId
      assert.match(harborId, /^perf_/)
      await postHook(`${base}/hook`, {
        hookEventName: 'PostToolUse',
        conversationId: 'dir-harbor',
        error: '',
        toolCall: { name: 'mcp_theater-director_theater_new', args: { title: 'Rainy Harbor' } },
      })

      const newB = await dirClient.callTool({
        name: 'theater_new',
        arguments: { title: 'Midnight Express' },
      })
      assert.notEqual(newB.isError, true)
      const expressId = (JSON.parse(((newB.content as { text?: string }[])[0]?.text) ?? '{}') as { theaterId: string }).theaterId
      assert.match(expressId, /^perf_/)
      assert.notEqual(harborId, expressId)
      await postHook(`${base}/hook`, {
        hookEventName: 'PostToolUse',
        conversationId: 'dir-express',
        error: '',
        toolCall: { name: 'mcp_theater-director_theater_new', args: { title: 'Midnight Express' } },
      })

      // theater_list reports both titled performances and activeTheaterId
      const listToolRes = await dirClient.callTool({ name: 'theater_list', arguments: {} })
      const listText = (listToolRes.content as { type: string; text?: string }[])[0]?.text ?? '{}'
      const parsedList = JSON.parse(listText) as { activeTheaterId: string; theaters: { id: string; title: string | null }[] }
      assert.equal(parsedList.activeTheaterId, expressId)
      assert.equal(parsedList.theaters.find(t => t.id === harborId)?.title, 'Rainy Harbor')
      assert.equal(parsedList.theaters.find(t => t.id === expressId)?.title, 'Midnight Express')

      // Typo'd theaterId fails loudly instead of silently creating a phantom theater
      const typoRes = await dirClient.callTool({
        name: 'theater_state',
        arguments: { theaterId: 'perf_typo_ghost' },
      })
      assert.equal(typoRes.isError, true)
      assert.equal(fs.existsSync(path.join(tmpDir, 'perf_typo_ghost')), false)

      // Spawn "alice" in harbor (explicit theaterId needed only because express is active)
      const spawnHarbor = await dirClient.callTool({
        name: 'theater_spawn',
        arguments: { theaterId: harborId, actor: 'alice', persona: 'Harbor Alice' },
      })
      assert.notEqual(spawnHarbor.isError, true)

      // Concurrent spawn in active express (omitting theaterId) before SessionStart claims harbor's slot must be rejected
      const blockedExpress = await dirClient.callTool({
        name: 'theater_spawn',
        arguments: { actor: 'alice', persona: 'Express Alice' },
      })
      assert.equal(blockedExpress.isError, true)

      const startHarbor = await postHook(`${base}/hook`, {
        hookEventName: 'SessionStart',
        conversationId: 'conv-harbor-alice',
      })
      assert.match(startHarbor.json.injectSteps[0].systemMessage.systemMessage, /Harbor Alice/)

      // Now active express can spawn its own "alice" WITHOUT repeating theaterId
      const spawnExpress = await dirClient.callTool({
        name: 'theater_spawn',
        arguments: { actor: 'alice', persona: 'Express Alice' },
      })
      assert.notEqual(spawnExpress.isError, true)
      const startExpress = await postHook(`${base}/hook`, {
        hookEventName: 'SessionStart',
        conversationId: 'conv-express-alice',
      })
      assert.match(startExpress.json.injectSteps[0].systemMessage.systemMessage, /Express Alice/)

      // Both characters speak through shared /mcp?role=character and /hook
      await charClient.callTool({ name: 'speak', arguments: { content: 'Fog is rolling in.' } })
      await postHook(`${base}/hook`, {
        hookEventName: 'PostToolUse',
        conversationId: 'conv-harbor-alice',
        error: '',
        toolCall: { name: 'mcp_theater-char_speak', args: { content: 'Fog is rolling in.' } },
      })
      await postHook(`${base}/hook`, {
        hookEventName: 'PostInvocation',
        conversationId: 'conv-harbor-alice',
        invocationNum: 0,
      })

      await charClient.callTool({ name: 'speak', arguments: { content: 'Tickets please.' } })
      await postHook(`${base}/hook`, {
        hookEventName: 'PostToolUse',
        conversationId: 'conv-express-alice',
        error: '',
        toolCall: { name: 'mcp_theater-char_speak', args: { content: 'Tickets please.' } },
      })
      await postHook(`${base}/hook`, {
        hookEventName: 'PostInvocation',
        conversationId: 'conv-express-alice',
        invocationNum: 0,
      })

      // Cold restart server and verify zero-param /hook still delivers isolated pushes to each Director
      await charClient.close()
      await dirClient.close()
      charClient = undefined
      dirClient = undefined
      await handle.stop()

      handle = createTheaterServer({ dataDir: tmpDir, port: 0 })
      ;({ port } = await handle.start())
      base = `http://127.0.0.1:${port}`

      const harborPush = await postHook(`${base}/hook`, {
        hookEventName: 'PreInvocation',
        conversationId: 'dir-harbor',
        invocationNum: 0,
      })
      const expressPush = await postHook(`${base}/hook`, {
        hookEventName: 'PreInvocation',
        conversationId: 'dir-express',
        invocationNum: 0,
      })
      assert.match(harborPush.json.injectSteps[0].systemMessage.systemMessage, /Fog is rolling in\./)
      assert.doesNotMatch(harborPush.json.injectSteps[0].systemMessage.systemMessage, /Tickets please\./)
      assert.match(expressPush.json.injectSteps[0].systemMessage.systemMessage, /Tickets please\./)
      assert.doesNotMatch(expressPush.json.injectSteps[0].systemMessage.systemMessage, /Fog is rolling in\./)
    } finally {
      await charClient?.close()
      await dirClient?.close()
      await handle.stop()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('returns preset character card to Director on theater_spawn without duplicating it into Character SessionStart', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theater-mcp-card-http-'))
    const pluginsDir = path.join(tmpDir, 'plugins')
    const agentsDir = path.join(pluginsDir, 'agents-theater-cast-fz', 'agents')
    fs.mkdirSync(agentsDir, { recursive: true })
    fs.writeFileSync(
      path.join(agentsDir, 'fz-artoria.md'),
      '---\nname: fz-artoria\nsubagent: true\n---\n\n# 阿尔托莉雅\n作为王，这是理所当然的职责。\n',
    )

    const handle = createTheaterServer({
      dataDir: path.join(tmpDir, 'data'),
      port: 0,
      castDirs: [pluginsDir],
    })
    const { port } = await handle.start()
    const base = `http://127.0.0.1:${port}`
    let dirClient: Client | undefined

    try {
      dirClient = await connectMcpClient(`${base}/mcp?role=director`)
      await dirClient.callTool({ name: 'theater_new', arguments: { title: '王之酒宴' } })

      const spawnRes = await dirClient.callTool({
        name: 'theater_spawn',
        arguments: { actor: 'artoria', agent: 'fz-artoria' },
      })
      assert.notEqual(spawnRes.isError, true)
      const spawnText = (spawnRes.content as { text?: string }[])[0]?.text ?? ''
      assert.match(spawnText, /已加载预置角色卡: fz-artoria/)
      assert.match(spawnText, /作为王，这是理所当然的职责/)

      // Character SessionStart must NOT receive duplicate persona when persona was omitted
      const startHook = await postHook(`${base}/hook`, {
        hookEventName: 'SessionStart',
        conversationId: 'conv-artoria',
      })
      assert.deepEqual(startHook.json, {})

      // Director can re-read the card anytime via theater_inspect
      const inspectRes = await dirClient.callTool({
        name: 'theater_inspect',
        arguments: { actor: 'artoria' },
      })
      const inspectText = (inspectRes.content as { text?: string }[])[0]?.text ?? ''
      assert.match(inspectText, /预置角色卡:/)
      assert.match(inspectText, /作为王，这是理所当然的职责/)
    } finally {
      await dirClient?.close()
      await handle.stop()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
