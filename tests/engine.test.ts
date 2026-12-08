import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { TheaterEngine, TheaterRegistry } from '../src/core/engine.js'
import { JsonlEventStore, MemoryEventStore } from '../src/core/event-store.js'

describe('TheaterEngine', () => {
  it('enforces single-slot pendingSpawn and rejects duplicate actors', () => {
    const engine = new TheaterEngine('t1', new MemoryEventStore())
    engine.queueSpawn({ actor: 'alice', persona: 'Calm intelligence agent' })

    assert.throws(
      () => engine.queueSpawn({ actor: 'bob', persona: 'Contact' }),
      /pendingSpawn "alice" is still unclaimed/,
    )

    const claimed = engine.claimPendingSpawn('conv-alice')
    assert.equal(claimed?.actor, 'alice')
    assert.equal(engine.getActorByConvId('conv-alice'), 'alice')

    // Second spawn succeeds once first slot is claimed
    engine.queueSpawn({ actor: 'bob', persona: 'Contact' })
    assert.throws(
      () => engine.queueSpawn({ actor: 'alice', persona: 'Duplicate' }),
      /pendingSpawn "bob" is still unclaimed/,
    )
    engine.claimPendingSpawn('conv-bob')
    assert.throws(
      () => engine.queueSpawn({ actor: 'alice', persona: 'Duplicate' }),
      /already exists/,
    )
  })

  it('forwards speak/act/perceive verbatim, blocks private think, and strips toolSummary', () => {
    const engine = new TheaterEngine('t2', new MemoryEventStore())
    engine.queueSpawn({ actor: 'alice', persona: 'Agent Alice' })
    engine.claimPendingSpawn('conv-alice')
    engine.queueSpawn({ actor: 'bob', persona: 'Agent Bob' })
    engine.claimPendingSpawn('conv-bob')

    const t1 = engine.recordToolByConvId('conv-alice', 'think', {
      thought: 'Secret suspicion',
      toolSummary: 'Host added summary',
    })
    assert.equal(t1?.entry.ref, 'alice:t1:1')
    assert.equal(t1?.shouldTerminate, false)
    assert.deepEqual(t1?.entry.kind === 'tool' ? t1.entry.args : null, { thought: 'Secret suspicion' })

    const t2 = engine.recordToolByConvId('conv-alice', 'speak', {
      target: 'bob',
      content: 'Did you bring the key?',
      toolSummary: 'Speak to Bob',
    })
    assert.equal(t2?.entry.ref, 'alice:t1:2')
    assert.equal(t2?.shouldTerminate, true)

    // Forwarding private think must be hard-rejected
    assert.throws(
      () => engine.forward('alice:t1:1', ['bob']),
      /Refusing to forward private think entry/,
    )

    const fwd = engine.forward('alice:t1:2', ['bob', 'bob'])
    assert.deepEqual(fwd.to, ['bob'])
    assert.equal(fwd.rendered, '[alice 对 bob 说] Did you bring the key?')

    engine.deliver(['bob'], 'Carol has mud on her boots.', 'perception')
    const inbox = engine.drainActorInboxByConvId('conv-bob')
    assert.equal(
      inbox,
      '[alice 对 bob 说] Did you bring the key?\n\n[感知/回忆] Carol has mud on her boots.',
    )
    assert.equal(engine.drainActorInboxByConvId('conv-bob'), null)

    const report = engine.inspect('bob', 5)
    assert.match(report, /\[角色档案: bob\]/)
    assert.match(report, /Did you bring the key\?/)
    assert.match(report, /\[感知\/回忆\] Carol has mud on her boots\./)
  })

  it('reconstructs full state from JsonlEventStore after cold restart', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theater-mcp-engine-'))
    try {
      const store1 = new JsonlEventStore(tmpDir, 'rainy_tavern')
      const engine1 = new TheaterEngine('rainy_tavern', store1)
      engine1.bindDirector('conv-director')
      engine1.queueSpawn({ actor: 'alice', persona: 'Agent Alice', allowedTools: ['think', 'speak'] })
      engine1.claimPendingSpawn('conv-alice')
      engine1.queueSpawn({ actor: 'bob', persona: 'Agent Bob' })
      engine1.claimPendingSpawn('conv-bob')
      engine1.recordToolByConvId('conv-alice', 'speak', { content: 'Hello from before restart' })
      engine1.flushTurnByConvId('conv-alice')
      engine1.forward('alice:t1:1', ['bob'])

      // Forwarding/delivering to an unregistered actor must fail loudly
      assert.throws(() => engine1.deliver(['ghost'], 'Hi'), /Unknown recipient character/)
      assert.throws(() => engine1.forward('alice:t1:1', ['ghost']), /Unknown recipient character/)

      // Cold restart: new store + engine reading only events.jsonl
      const store2 = new JsonlEventStore(tmpDir, 'rainy_tavern')
      const engine2 = new TheaterEngine('rainy_tavern', store2)

      assert.equal(engine2.getDirectorConvId(), 'conv-director')
      assert.equal(engine2.getActorByConvId('conv-alice'), 'alice')
      assert.deepEqual(engine2.getActorSpec('alice')?.allowedTools, ['think', 'speak'])
      assert.equal(engine2.getStateSnapshot().actors.alice?.nextTurn, 2)
      assert.deepEqual(engine2.getStateSnapshot().inboxes.bob, ['[alice 说] Hello from before restart'])

      const pushed = engine2.drainDirectorPush()
      assert.ok(pushed?.includes('(alice:t1:1) speak'))
      assert.equal(engine2.drainDirectorPush(), null)
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('enforces server-wide single-slot pendingSpawn across performances and auto-expires abandoned slots', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'theater-mcp-registry-'))
    try {
      let clock = 1_700_000_000_000
      const registry = new TheaterRegistry(tmpDir, {
        pendingSpawnTtlMs: 120_000,
        now: () => clock,
      })

      const perfA = registry.createTheater({ title: 'Harbor Fog' })
      const perfB = registry.createTheater({ title: 'Night Train' })
      assert.notEqual(perfA.theaterId, perfB.theaterId)
      assert.equal(perfA.getTitle(), 'Harbor Fog')
      assert.equal(perfB.getTitle(), 'Night Train')
      assert.equal(registry.getActiveTheaterId(), perfB.theaterId)

      // Resolving unknown explicit theaterId fails loudly without creating phantom theaters
      assert.throws(() => registry.resolveForDirector('nonexistent_id'), /not found/)
      assert.equal(registry.has('nonexistent_id'), false)

      // Queueing in perfA locks the server-wide slot against perfB
      registry.queueSpawn(perfA.theaterId, { actor: 'alice', persona: 'Harbor witness' })
      assert.throws(
        () => registry.queueSpawn(perfB.theaterId, { actor: 'bob', persona: 'Conductor' }),
        new RegExp(`theater "${perfA.theaterId}" still has unclaimed pendingSpawn "alice"`),
      )

      // Advancing past TTL auto-cancels the abandoned slot in perfA and unblocks perfB
      clock += 120_000
      registry.queueSpawn(perfB.theaterId, { actor: 'bob', persona: 'Conductor' })
      assert.equal(perfA.getPendingSpawn(), null)
      assert.ok(perfA.getEvents().some(e => e.type === 'spawn_cancelled' && e.actor === 'alice' && e.reason === 'expired'))
      assert.equal(perfA.getActorSpec('alice'), undefined)

      // Claiming bob in perfB frees the global slot so perfA can retry alice cleanly
      assert.equal(perfB.claimPendingSpawn('conv-bob')?.actor, 'bob')
      registry.queueSpawn(perfA.theaterId, { actor: 'alice', persona: 'Harbor witness v2' })
      assert.equal(perfA.claimPendingSpawn('conv-alice')?.actor, 'alice')
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true })
    }
  })
})
