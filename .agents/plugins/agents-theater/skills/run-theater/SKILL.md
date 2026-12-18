---
name: run-theater
description: Run and troubleshoot multi-character emergent theater sessions using the local agents-theater-mcp Streamable HTTP server and Antigravity hooks.
---

# Running Agents Theater

## Prerequisites

1. Build and start the local Streamable HTTP MCP + Hook server in this repository:

```bash
pnpm install
pnpm build
pnpm serve
```

Default listen address: `http://127.0.0.1:38471` (override with `THEATER_MCP_PORT`, `THEATER_MCP_HOST`, `THEATER_DATA_DIR`).

2. Select the `theater-director` agent in Antigravity (defined in `.agents/plugins/agents-theater/agents/theater-director.md`).

## Strict Execution Rules

- **Multi-performance isolation**: Start each new performance with `theater_new({ title })`, which generates and returns `theaterId` and sets it as the active performance. Subsequent Director tool calls default to the active performance; pass `theaterId` only when resuming a historical performance (from `theater_list`) or disambiguating concurrent performances. Hooks route automatically across performances by unforgeable `conversationId`.
- **Serial character spawn + card supervision**: Call `theater_spawn({ actor, agent?, persona? })` -> wait for result -> call `invoke_subagent` (pass `agent: "<TypeName>"` for preset cast agents so the server loads and returns the character card to the Director without re-injecting it into the subagent). Never spawn two characters in parallel (enforced by server-wide single-slot `pendingSpawn`, which auto-expires after 120s if abandoned).
- **Deliver before wake**: Call `theater_forward` / `theater_deliver` -> wait for result -> call `send_message` with a minimal wake-up phrase (`"继续你的行动。"`). Never repeat story prose inside `send_message`.
- **Arbitration, observation/recall loop, and reject**: Prefer `theater_forward(ref, to)` for verbatim `speak`/`act` pass-through (`think`, `perceive`, and `recall` refs are hard-rejected); for `perceive`/`recall`, reply privately via `theater_deliver(to: [actor], kind: "perception")` and immediately re-wake that actor so inquiry never forfeits their turn (never expose `recall` to bystanders; for `perceive`, optionally narrate observable outward behavior to bystanders via `theater_deliver(to: [bystanders], kind: "world")`); use `theater_deliver(to: [others], kind: "world")` for coarse-outline scene updates (preserve real blind spots for `perceive`) and perspective/style display rewrites **without altering facts or appending undeclared follow-up actions on any character's behalf**; reject unilateral/god-moding, hallucinated details, inner-thought leaks inside `speak`/`act`, or out-of-character turns via `theater_deliver(to: [actor], kind: "warning")` without broadcasting to others, then wake only that actor to redo the beat.
- **Cold recovery**: All durable state is persisted in `.theater/<theaterId>/events.jsonl` and lazily replayed when the server restarts.
