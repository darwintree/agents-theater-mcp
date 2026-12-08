import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { TheaterEngine, TheaterRegistry } from '../src/core/engine.js'
import { MemoryEventStore } from '../src/core/event-store.js'
import { AntigravityHookAdapter } from '../src/hooks/antigravity.js'

describe('AntigravityHookAdapter', () => {
  it('runs SessionStart claim, PreInvocation(0) gating, PostToolUse unforgeable commit, and PostInvocation terminate', () => {
    const engine = new TheaterEngine('hook_test', new MemoryEventStore())
    const hooks = new AntigravityHookAdapter()

    // 1. Director auto-binds on first successful theater_* tool call
    engine.queueSpawn({ actor: 'alice', persona: 'Calm spy' })
    hooks.handle(engine, {
      hookEventName: 'PostToolUse',
      conversationId: 'conv-dir',
      error: '',
      toolCall: { name: 'mcp_theater-director_theater_spawn', args: { actor: 'alice', persona: 'Calm spy' } },
    })
    assert.equal(engine.isDirector('conv-dir'), true)

    engine.deliver(['alice'], 'Rain falls outside the tavern.', 'world')

    // 2. Character SessionStart claims pendingSpawn and injects persona
    const startOut = hooks.handle(engine, {
      hookEventName: 'SessionStart',
      conversationId: 'conv-alice',
    })
    assert.deepEqual(startOut, {
      injectSteps: [{ systemMessage: { systemMessage: '[角色设定: alice]\nCalm spy' } }],
    })

    // 3. PreInvocation(invocationNum: 0) drains opening message
    const pre0 = hooks.handle(engine, {
      hookEventName: 'PreInvocation',
      conversationId: 'conv-alice',
      invocationNum: 0,
    })
    assert.deepEqual(pre0, {
      injectSteps: [{ userMessage: 'Rain falls outside the tavern.' }],
    })

    // 4. Mid-turn message queued AFTER think must NOT inject at invocationNum === 1
    engine.deliver(['alice'], 'Should wait until next wake-up.', 'world')
    const pre1 = hooks.handle(engine, {
      hookEventName: 'PreInvocation',
      conversationId: 'conv-alice',
      invocationNum: 1,
    })
    assert.deepEqual(pre1, {})

    // 5. Failed/errored PostToolUse must not commit or set terminate
    hooks.handle(engine, {
      hookEventName: 'PostToolUse',
      conversationId: 'conv-alice',
      error: 'permission timed out',
      toolCall: { name: 'mcp_theater-char_speak', args: { content: 'Should be ignored' } },
    })
    assert.equal(engine.getStateSnapshot().entryCount, 0)
    assert.deepEqual(
      hooks.handle(engine, { hookEventName: 'PostInvocation', conversationId: 'conv-alice', invocationNum: 0 }),
      {},
    )

    // 6. Parallel [think, speak] commits strictly by conv-alice (even if args had spoofed fields)
    hooks.handle(engine, {
      hookEventName: 'PostToolUse',
      conversationId: 'conv-alice',
      error: '',
      toolCall: {
        name: 'mcp_theater-char_think',
        args: { thought: 'Stay sharp', toolSummary: 'strip me' },
      },
    })
    hooks.handle(engine, {
      hookEventName: 'PostToolUse',
      conversationId: 'conv-alice',
      error: '',
      toolCall: {
        name: 'mcp_theater-char_speak',
        args: { target: 'bob', content: 'Quiet road tonight?', toolSummary: 'strip me' },
      },
    })

    // 7. PostInvocation flushes both entries and terminates cleanly
    const postInv = hooks.handle(engine, {
      hookEventName: 'PostInvocation',
      conversationId: 'conv-alice',
      invocationNum: 0,
    })
    assert.deepEqual(postInv, { terminationBehavior: 'terminate' })

    // 8. Director PreInvocation auto-receives settled turn output
    const dirPre = hooks.handle(engine, {
      hookEventName: 'PreInvocation',
      conversationId: 'conv-dir',
      invocationNum: 0,
    })
    const injected = dirPre.injectSteps?.[0]
    assert.ok(injected !== undefined && 'systemMessage' in injected)
    assert.match(injected.systemMessage.systemMessage, /\[alice 本拍产出 \(t1\)\]/)
    assert.match(injected.systemMessage.systemMessage, /\(alice:t1:1\) think: \{"thought":"Stay sharp"\}/)
    assert.match(injected.systemMessage.systemMessage, /\(alice:t1:2\) speak: \{"target":"bob","content":"Quiet road tonight\?"\}/)
    assert.doesNotMatch(injected.systemMessage.systemMessage, /toolSummary/)
  })

  it('denies Character calling Director or disallowed tools in PreToolUse and recovers plain-text derailment on Stop', () => {
    const engine = new TheaterEngine('guard_test', new MemoryEventStore())
    const hooks = new AntigravityHookAdapter()
    engine.bindDirector('conv-dir')
    engine.queueSpawn({ actor: 'mute', persona: 'Silent observer', allowedTools: ['think', 'perceive'] })
    hooks.handle(engine, { hookEventName: 'SessionStart', conversationId: 'conv-mute' })

    const denyDir = hooks.handle(engine, {
      hookEventName: 'PreToolUse',
      conversationId: 'conv-mute',
      toolCall: { name: 'mcp_theater-director_theater_state', args: {} },
    })
    assert.equal(denyDir.decision, 'deny')

    const denySpeak = hooks.handle(engine, {
      hookEventName: 'PreToolUse',
      conversationId: 'conv-mute',
      toolCall: { name: 'mcp_theater-char_speak', args: { content: 'Not allowed' } },
    })
    assert.equal(denySpeak.decision, 'deny')
    assert.ok(engine.getRuntimeSnapshot().recentEvents.some(e => e.type === 'tool_denied' && e.tool === 'speak'))

    // Plain-text derailment on Stop(NO_TOOL_CALL)
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theater-mcp-stop-'))
    try {
      const txPath = path.join(tmpDir, 'transcript.jsonl')
      fs.writeFileSync(
        txPath,
        `${JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'I forgot to use a tool and just wrote prose.' })}\n`,
      )
      hooks.handle(engine, {
        hookEventName: 'Stop',
        conversationId: 'conv-mute',
        terminationReason: 'NO_TOOL_CALL',
        transcriptPath: txPath,
      })
      const pushed = engine.drainDirectorPush()
      assert.ok(pushed?.includes('(mute:t1:1) text:'))
      assert.ok(pushed?.includes('I forgot to use a tool and just wrote prose.'))
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('binds preset character agents without injecting duplicate persona when persona is omitted', () => {
    const engine = new TheaterEngine('preset_test', new MemoryEventStore())
    const hooks = new AntigravityHookAdapter()
    engine.bindDirector('conv-dir')
    engine.queueSpawn({ actor: 'detective' })
    engine.deliver(['detective'], '傍晚的港口咖啡馆，窗外飘着细雨。', 'world')

    const startOut = hooks.handle(engine, {
      hookEventName: 'SessionStart',
      conversationId: 'conv-detective',
    })
    assert.deepEqual(startOut, {})
    assert.equal(engine.getActorByConvId('conv-detective'), 'detective')

    const pre0 = hooks.handle(engine, {
      hookEventName: 'PreInvocation',
      conversationId: 'conv-detective',
      invocationNum: 0,
    })
    assert.deepEqual(pre0, {
      injectSteps: [{ userMessage: '傍晚的港口咖啡馆，窗外飘着细雨。' }],
    })
    assert.match(engine.inspect('detective'), /\(内置于预置角色 Agent\)/)
  })

  it('routes hooks across concurrent performances by conversationId and ignores unrelated sessions', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theater-mcp-multi-hook-'))
    try {
      const registry = new TheaterRegistry(tmpDir)
      const hooks = new AntigravityHookAdapter()

      const p1 = registry.createTheater({ title: 'Story One' })
      hooks.handleWithRegistry(registry, {
        hookEventName: 'PostToolUse',
        conversationId: 'conv-dir-1',
        error: '',
        toolCall: { name: 'mcp_theater-director_theater_new', args: { title: 'Story One' } },
      })

      const p2 = registry.createTheater({ title: 'Story Two' })
      hooks.handleWithRegistry(registry, {
        hookEventName: 'PostToolUse',
        conversationId: 'conv-dir-2',
        error: '',
        toolCall: { name: 'mcp_theater-director_theater_new', args: { title: 'Story Two' } },
      })

      // theater_list must NOT rebind conv-dir-1 away from p1
      hooks.handleWithRegistry(registry, {
        hookEventName: 'PostToolUse',
        conversationId: 'conv-dir-1',
        error: '',
        toolCall: { name: 'mcp_theater-director_theater_list', args: {} },
      })
      assert.equal(registry.getTheaterIdByDirectorConvId('conv-dir-1'), p1.theaterId)
      assert.equal(registry.getTheaterIdByDirectorConvId('conv-dir-2'), p2.theaterId)

      // Unrelated session hooks with no pendingSpawn return {} without mutating any theater
      assert.deepEqual(
        hooks.handleWithRegistry(registry, { hookEventName: 'SessionStart', conversationId: 'conv-unrelated' }),
        {},
      )
      assert.deepEqual(
        hooks.handleWithRegistry(registry, {
          hookEventName: 'PreInvocation',
          conversationId: 'conv-unrelated',
          invocationNum: 0,
        }),
        {},
      )

      // Spawn same actor ID "alice" in both performances serially via global single slot
      registry.queueSpawn(p1.theaterId, { actor: 'alice', persona: 'Alice in Story One' })
      const start1 = hooks.handleWithRegistry(registry, {
        hookEventName: 'SessionStart',
        conversationId: 'conv-alice-1',
      })
      assert.match(JSON.stringify(start1), /Alice in Story One/)

      registry.queueSpawn(p2.theaterId, { actor: 'alice', persona: 'Alice in Story Two' })
      const start2 = hooks.handleWithRegistry(registry, {
        hookEventName: 'SessionStart',
        conversationId: 'conv-alice-2',
      })
      assert.match(JSON.stringify(start2), /Alice in Story Two/)

      // Both characters act concurrently without any ?theater= query parameter
      hooks.handleWithRegistry(registry, {
        hookEventName: 'PostToolUse',
        conversationId: 'conv-alice-1',
        error: '',
        toolCall: { name: 'mcp_theater-char_speak', args: { content: 'Line from story one' } },
      })
      hooks.handleWithRegistry(registry, {
        hookEventName: 'PostToolUse',
        conversationId: 'conv-alice-2',
        error: '',
        toolCall: { name: 'mcp_theater-char_speak', args: { content: 'Line from story two' } },
      })
      assert.deepEqual(
        hooks.handleWithRegistry(registry, {
          hookEventName: 'PostInvocation',
          conversationId: 'conv-alice-1',
          invocationNum: 0,
        }),
        { terminationBehavior: 'terminate' },
      )
      assert.deepEqual(
        hooks.handleWithRegistry(registry, {
          hookEventName: 'PostInvocation',
          conversationId: 'conv-alice-2',
          invocationNum: 0,
        }),
        { terminationBehavior: 'terminate' },
      )

      // Cold restart registry on same dataDir -> routing index reconstructs from events.jsonl
      const restarted = new TheaterRegistry(tmpDir)
      const restartedHooks = new AntigravityHookAdapter()
      const push1 = restartedHooks.handleWithRegistry(restarted, {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-dir-1',
        invocationNum: 0,
      })
      const push2 = restartedHooks.handleWithRegistry(restarted, {
        hookEventName: 'PreInvocation',
        conversationId: 'conv-dir-2',
        invocationNum: 0,
      })
      assert.match(JSON.stringify(push1), /Line from story one/)
      assert.doesNotMatch(JSON.stringify(push1), /Line from story two/)
      assert.match(JSON.stringify(push2), /Line from story two/)
      assert.doesNotMatch(JSON.stringify(push2), /Line from story one/)
      assert.notEqual(p1.theaterId, p2.theaterId)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
