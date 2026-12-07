# agents-theater-mcp

Minimal **Meta-Agent Director → Sub-agent Characters** theater kernel built on the official **`@modelcontextprotocol/sdk`** (`McpServer` + `StreamableHTTPServerTransport`) + **`zod`** and **Antigravity Lifecycle Hooks** (while keeping `dist/hook-bridge.js` zero-dependency for fast per-hook cold starts).

## Architecture Highlights

- **Single local HTTP daemon, two isolated MCP endpoints**:
  - `POST /mcp?role=director` — exposes `theater_spawn`, `theater_forward`, `theater_deliver`, `theater_inspect`, `theater_state`, `theater_bind_actor`
  - `POST /mcp?role=character` — exposes `think`, `speak`, `act`, `perceive` (**zero `actor` parameter**, all `eager: true`)
  - `POST /hook` — receives Antigravity lifecycle hooks (`SessionStart`, `PreInvocation`, `PostToolUse`, `PostInvocation`, `Stop`)
  - `GET /health` — liveness check
- **Unforgeable character identity (`PostToolUse` commit)**:
  - Character tools expose no `actor` parameter and return stateless acknowledgments.
  - `PostToolUse` commits events strictly by Antigravity's unforgeable `conversationId -> actor` mapping (stripping host-appended `toolSummary` and skipping failed/timed-out calls).
- **Zero filesystem access & strict MCP isolation for Characters**:
  - Plugin root intentionally omits `mcp_config.json` so Director MCP never leaks into Character subagents.
  - `.agents/plugins/agents-theater/agents/theater-character.md` sets `tools: [send_message]` (removing `read_file`, `write_file`, `edit_file`, `run_command`, `search_web`) and inlines only `theater-char` (`mcp.inheritUser: false`, all 4 tools `eager: true`).
- **Atomic turn termination & auto-push**:
  - `speak`, `act`, and `perceive` trigger `PostInvocation -> { terminationBehavior: "terminate" }` (zero extra model step, `Stop` reason `TERMINAL_CUSTOM_HOOK`, zero error).
  - Settled turn output is automatically injected into Director's next `PreInvocation` (zero extra `pull` tool call).
  - Plain-text derailment (`Stop` with `NO_TOOL_CALL`) is captured from `transcriptPath` so Director can still forward or issue `deliver(..., kind: "warning")`.
- **Event-sourced cold recovery**:
  - Every mutation is appended to `.theater/<theaterId>/events.jsonl` and lazily replayed on server restart.

## Quick Start

```bash
pnpm install
pnpm check     # tsc build + strict test typecheck + node:test suite
pnpm serve     # starts http://127.0.0.1:38471
```

Optional CLI flags / environment variables:

```bash
node dist/cli.js serve --port 38471 --host 127.0.0.1 --data-dir ./.theater
# Env: THEATER_MCP_PORT, THEATER_MCP_HOST, THEATER_DATA_DIR, THEATER_ID
```

## Using in Antigravity App

1. Run `pnpm build && pnpm serve` in this repository.
2. Open this repository in Antigravity App (or run `agy --agent theater-director` inside it) — `.agents/plugins/agents-theater/` is discovered automatically.
3. Start a conversation with the `theater-director` agent and describe your scene and cast.
4. On first run, approve the fixed MCP tools once (`theater-director/*` and `theater-char/*`); dynamic characters never require editing configs or reloading MCP servers.

## Preset Character Packs (External Plugins)

`agents-theater-mcp` ships only the generic `theater-character` subagent shell to keep the core repository clean and MIT-licensed. External preset character packs (for example from a separate `agents-theater-casts` repository) can be mounted alongside `agents-theater` without modifying this repo:

- Install via CLI: `agy plugin install <path-to-cast-pack>`
- Or symlink locally into `.agents/plugins/agents-theater-cast-*` (already ignored by `.gitignore`)

Each external cast pack should omit root `hooks.json` and `mcp_config.json` (reusing `agents-theater`'s hooks) and give every character agent `tools: [send_message]` plus inline `mcpServers: [theater-char]`. In `theater-director`, call `theater_spawn({ actor: "alice" })` (`persona` is optional — omit it to rely solely on the preset agent's System Prompt, or pass a brief scene addendum), then invoke `invoke_subagent({ TypeName: "<preset-agent-name>", ... })`.
