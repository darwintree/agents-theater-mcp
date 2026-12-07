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

      // Official MCP Client connects to character endpoint
      charClient = await connectMcpClient(`${base}/mcp?role=character&theater=demo`)
      const { tools: charTools } = await charClient.listTools()
      assert.deepEqual(charTools.map(t => t.name), ['think', 'speak', 'act', 'perceive'])
      for (const tool of charTools) {
        const props = (tool.inputSchema.properties ?? {}) as Record<string, unknown>
        assert.equal('actor' in props, false)
      }

      // Character endpoint rejects Director tools cleanly
      const forbidden = await charClient.callTool({ name: 'theater_state', arguments: {} })
      assert.equal(forbidden.isError, true)

      // Official MCP Client connects to director endpoint
      dirClient = await connectMcpClient(`${base}/mcp?role=director&theater=demo`)
      const { tools: dirTools } = await dirClient.listTools()
      assert.deepEqual(
        dirTools.map(t => t.name),
        ['theater_spawn', 'theater_forward', 'theater_deliver', 'theater_inspect', 'theater_state', 'theater_bind_actor'],
      )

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

      // Director reconnects via official SDK Client and forwards alice:t1:1 after restart
      dirClient = await connectMcpClient(`${base}/mcp?role=director&theater=demo`)
      const fwdRes = await dirClient.callTool({
        name: 'theater_forward',
        arguments: { ref: 'alice:t1:1', to: ['bob'] },
      })
      assert.notEqual(fwdRes.isError, true)
    } finally {
      await charClient?.close()
      await dirClient?.close()
      await handle.stop()
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
