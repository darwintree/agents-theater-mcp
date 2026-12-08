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
- **Serial character spawn**: Call `theater_spawn` -> wait for result -> call `invoke_subagent` (using either generic `theater-character` with `persona`, or a preset character agent from an installed cast pack where `persona` is optional). Never spawn two characters in parallel (enforced by server-wide single-slot `pendingSpawn`, which auto-expires after 120s if abandoned).
- **Deliver before wake**: Call `theater_forward` / `theater_deliver` -> wait for result -> call `send_message` with a minimal wake-up phrase (`"继续你的行动。"`). Never repeat story prose inside `send_message`.
- **Zero-copy pass-through**: Prefer `theater_forward(ref, to)` over rewriting dialogue in `theater_deliver`. Private `think` refs are hard-rejected by the server.
- **Cold recovery**: All durable state is persisted in `.theater/<theaterId>/events.jsonl` and lazily replayed when the server restarts.
