# `live-push` v1 — Specification (`spec-live-push.md`)

**Effort:** `live-push v1` (standalone reusable local live-session wake bridge for Antigravity App and `omp 19.0.1+`; to be referenced by `doc-coedit` `map.md` once implemented)  
**Date:** 2026-12-04  
**Evidence Base:** [live-push-bridge-plugins.md](file:///C:/Users/zhu_j/workspace/workdirs/.agents/skills/doc-coedit/.scratch/doc-coedit-v1/research/live-push-bridge-plugins.md)  
**Hard Policy Constraint:** **`agy acp` is permanently excluded** due to Terms of Service concerns and is never used or relied upon.

---

## 1. Purpose & Non-Goals

Provide a single, harness-agnostic local service and two thin host adapters so any local tool (`doc-coedit`, QGIS helpers, boards, CLI scripts) can **wake an already-open interactive conversation** in **Antigravity App** or **`omp`** by native `session_id` with a `message` and optional local image paths.

**Non-goals:**
- Zero LLM calls, prompt orchestration, or transcript scraping inside `live-push` (callers own their prompt text and any structured writeback files).
- No second/synthetic session store (always reuses native Antigravity `conversationId` and `omp` `sessionId`).
- Strictly loopback `127.0.0.1` only (never bound to `0.0.0.0`, never exposed over LAN/WAN).

---

## 2. Repository vs. Global Install Topology

**Single source-of-truth repository:** `C:\Users\zhu_j\workspace\agents\live-push\`

```text
C:\Users\zhu_j\workspace\agents\live-push\
├── .scratch\live-push-v1\
│   ├── spec-live-push.md
│   └── issues\                       # Implementation tickets (created next)
├── hub\                              # Single-port Bun Hub + CLI (zero npm deps)
│   └── src\
│       ├── server.ts                 # HTTP + WS Hub on 127.0.0.1:17321
│       ├── ensure-hub.ts             # Shared probe + detached auto-start helper
│       └── cli.ts                    # `live-push` CLI entrypoint
├── antigravity-plugin\               # Antigravity App plugin source
│   ├── plugin.json
│   ├── hooks.json                    # SessionStart / PreInvocation announce
│   ├── hooks\announce.mjs
│   ├── skills\live-push-id\SKILL.md  # `/live-push-id` helper
│   └── sidecars\bridge\
│       ├── sidecar.json              # { "command": "node", "args": ["main.mjs"], "restart_policy": "always" }
│       └── main.mjs                  # Outbound WS worker + agentapi wrapper
├── omp-plugin\                       # omp plugin source (package.json#omp.extensions)
│   ├── package.json
│   └── src\live-push.ts              # In-process Extension + `/live-push-id`
└── scripts\
    └── install.ps1                   # Links into global ~/.omp & ~/.gemini/config
```

**Global runtime wiring (`scripts/install.ps1`):**
- **`omp`:** Runs `omp plugin link C:\Users\zhu_j\workspace\agents\live-push\omp-plugin` (symlinks into `~/.omp/plugins/node_modules/`).
- **Antigravity App:** Installs/links `antigravity-plugin\` into `~/.gemini/config/plugins/live-push/` and prints the one-time sidecar enablement instruction (`sidecars["live-push/bridge"].enabled = true`). **Never** hand-edits `~/.gemini/config/config.json` from an agent turn.
- **Runtime state directory:** `%USERPROFILE%\.live-push\` holding:
  - `token` — 32-byte random hex Bearer secret (created on first Hub start, user-private ACL).
  - `hub.json` — `{ pid, port, version, started_at }`.
  - `hub.log` — bounded local diagnostic log (never logs `token` or message secrets).

---

## 3. Single-Port Hub & Lazy On-Demand Auto-Start (Windows)

- **One predefined port:** `127.0.0.1:17321` (overridable via `LIVE_PUSH_PORT`).
- **Reverse registration eliminates `port: 0`:** Callers always talk to `127.0.0.1:17321`. Multiple `omp` terminals and the Antigravity Sidecar connect **outbound** to `ws://127.0.0.1:17321/register` instead of opening per-process listening ports. When an `omp` terminal exits or crashes, its WebSocket drops and its session disappears immediately with zero stale files.
- **Lazy on-demand auto-start (no Windows Task Scheduler / boot script required):**
  1. Both `antigravity-plugin/sidecars/bridge/main.mjs` and `omp-plugin/src/live-push.ts` (main sessions only) call `ensureHub()` on startup and on reconnect failure:
     - Probe `GET http://127.0.0.1:17321/healthz` (`500 ms` timeout).
     - If unreachable, spawn `bun C:\Users\zhu_j\workspace\agents\live-push\hub\src\server.ts` with `detached: true`, `windowsHide: true`, `stdio: "ignore"`, and `.unref()`, then poll `/healthz` up to `3 s`.
  2. **Race safety:** `server.ts` binds `127.0.0.1:17321` exclusively. If two sessions launch simultaneously, the loser catches `EADDRINUSE`, verifies `/healthz` reports `"service": "live-push-hub"`, and exits `0`.
  3. **Process independence:** Because the Hub runs detached, closing Antigravity App leaves active `omp` sessions connected, and closing `omp` terminals leaves Antigravity App connected.

---

## 4. Native `session_id` Ownership & Subagent Exclusion

`live-push` routes strictly by each harness's native session identifier and excludes all subagents:

| Harness | Native `session_id` source | Subagent / Child Exclusion Guard |
| --- | --- | --- |
| **`omp`** | `ctx.sessionManager.getSessionId()` | Skip completely if `ctx.agent.kind !== "main"` or `Boolean(ctx.sessionManager.getHeader()?.parentSession)` (`task`, `/tan`, `advisor` never connect). |
| **Antigravity App** | `conversationId` from `SessionStart` / `PreInvocation` stdin JSON (or `$env:ANTIGRAVITY_CONVERSATION_ID`) | Sidecar validates via `agentapi get-conversation-metadata <id>` that `parentConversationId === ""` and `nestingDepth === 0` before admitting or sending. |

---

## 5. Hub HTTP & WebSocket Protocol

All routes except `GET /healthz` require `Authorization: Bearer <token>` (read from `%USERPROFILE%\.live-push\token`).

### 5.1 HTTP Endpoints

- **`GET /healthz`** → `200 { "ok": true, "service": "live-push-hub", "version": "1.0.0", "pid": 1234, "port": 17321 }`
- **`GET /sessions`** (optional `?workspace=<path>&harness=antigravity|omp`):
  - Returns `{ "sessions": [{ "harness", "session_id", "cwd", "workspace_paths", "title?", "pid?", "last_active_at" }] }`.
- **`POST /send`**:
  - Request:
    ```json
    {
      "session_id": "<native-id>",
      "harness": "omp",
      "message": "Read draft/requests/req_01.json and write draft/clarifications/cmt_01.json.",
      "title": "doc-coedit clarify",
      "images": ["C:/abs/path/crop.png"],
      "deliver_as": "auto",
      "timeout_ms": 10000
    }
    ```
    (`harness`, `title`, `images`, `deliver_as` [default `"auto"`], and `timeout_ms` [default `10000`] are optional.)
  - Responses:
    - `200`: `{ "ok": true, "request_id": "...", "harness": "...", "session_id": "...", "delivery": "prompt|followUp|steer|aside|agentapi" }`
    - `404`: `{ "ok": false, "error": "session_not_found" }`
    - `409`: `{ "ok": false, "error": "harness_worker_offline" }`
    - `502`: `{ "ok": false, "error": "delivery_failed", "detail": "..." }`
    - `504`: `{ "ok": false, "error": "timeout" }`
- **`POST /internal/announce`** (called by Antigravity `hooks.json` on `SessionStart` / `PreInvocation`, `<100 ms` budget, best-effort):
  - Registers/refreshes `{ "harness": "antigravity", "session_id", "workspace_paths", "cwd" }`. Hub asks the connected Antigravity Sidecar worker to verify top-level status (`parentConversationId === ""`, `nestingDepth === 0`) on first sight.

### 5.2 Outbound Worker WebSocket (`WS /register`)

- **Auth:** `Authorization: Bearer <token>` header on WS upgrade.
- **`omp` Extension (`role: "omp-session"`):**
  - Sends `{ type: "register", role: "omp-session", session_id, cwd, pid, title? }`.
  - Sends `{ type: "session_update", session_id, cwd, title? }` on `session_switch` / `session_clear`.
  - Receives `{ type: "send", request_id, session_id, message, images, deliver_as }` → replies `{ type: "ack", request_id, ok, delivery?, error? }`.
- **Antigravity Sidecar (`role: "antigravity-worker"`):**
  - Sends `{ type: "register", role: "antigravity-worker", pid }`.
  - Receives `{ type: "send", request_id, session_id, title, message, images }` → replies `{ type: "ack", request_id, ok, delivery: "agentapi", error? }`.
  - Receives `{ type: "metadata", request_id, session_id }` → replies `{ type: "metadata_result", request_id, ok, is_top_level, workspace_paths?, project_id? }`.

---

## 6. Per-Harness Delivery Semantics

### 6.1 `omp` Extension (`omp-plugin/src/live-push.ts`)

- **Connection & safety:** Uses `ctx.setTimeout` / `ctx.setInterval` and `try/catch` around all async WS/fetch logic (per `omp` `docs/extensions.md`, an uncaught async rejection tears down the `omp` session). Exponential backoff reconnect (`500 ms` → `5 s`); cleanly closes WS on `session_shutdown`.
- **Image handling:** For each path in `images[]` (readable `.png`/`.jpg`/`.jpeg`/`.webp` ≤ `4 MiB`), reads bytes and attaches `{ type: "image", data: base64, mimeType }` alongside `{ type: "text", text: message }` in `pi.sendUserMessage(blocks, ...)`.
- **Busy-turn rule (verified in `omp` `agent-session.ts`):**
  - When `deliver_as === "auto"`: if `ctx.isIdle()` is `true`, **omit `deliverAs`** so `pi.sendUserMessage` starts a new turn immediately; if `ctx.isIdle()` is `false`, pass `deliverAs: "followUp"`. Always set `attribution: "agent"`.
  - Explicit `"followUp"`, `"steer"`, or `"aside"` forwards directly (noting `"followUp"`/`"steer"` while idle only queues without starting a turn unless `ctx.isIdle()` omits it).

### 6.2 Antigravity App Sidecar (`antigravity-plugin/sidecars/bridge/main.mjs`)

- **Runtime:** Zero-dependency Node ESM (`"command": "node"` uses Antigravity App's bundled Node runtime).
- **`agentapi` invocation on Windows:** Invoke `execFile(process.env.ANTIGRAVITY_AGENTAPI_EXE, ['agentapi', ...])` when `ANTIGRAVITY_AGENTAPI_EXE` is set (never invoke `language_server.exe` without leading `'agentapi'`, and avoid `.bat` shell-quoting hazards).
- **Image handling:** Since `agentapi send-message` is text-only, append any `images[]` paths to the prompt body with a one-line instruction to inspect them via `read_file`.
- **Ordering:** Serialize `send-message` calls per `session_id` through an in-memory FIFO queue.

---

## 7. CLI, UX Helpers & Verification Plan

- **In-session UX:** `/live-push-id` in `omp` (`pi.registerCommand("live-push-id", ...)`) and Antigravity (`skills/live-push-id/SKILL.md`) displays the current native `session_id`, Hub connection state, and `127.0.0.1:17321` status.
- **CLI (`live-push`):**
  - `live-push ensure` / `live-push status` / `live-push stop`
  - `live-push list [--workspace <path>] [--json]`
  - `live-push send <session_id> <message> [--image <path>]... [--title <title>] [--deliver auto|followUp|steer|aside]`
- **Verification criteria:**
  1. Hub automated tests (`bun test`): auth rejection, single-port `EADDRINUSE` race safety, WS register/disconnect cleanup, `/send` routing, timeout (`504`), offline (`404`/`409`).
  2. Live Windows smoke tests:
     - `omp` TUI idle wake + busy `followUp` wake with an attached `.png`; verify subagent sessions (`ctx.agent.kind === "sub"`) do **not** appear in `GET /sessions`.
     - Antigravity App open conversation wake via Sidecar + `agentapi send-message` with `.png` path inspected by `read_file`; verify subagent conversations (`nestingDepth > 0`) are excluded.
     - Lazy auto-start test: kill Hub, start `omp` or Antigravity Sidecar, confirm Hub respawns detached with no console flash.

---

## 8. Proposed Implementation Tickets (Preview)

*(To be created under `C:\Users\zhu_j\workspace\agents\live-push\.scratch\live-push-v1\issues\` once approved:)*

1. **`01 — Hub server, Bearer auth, lazy ensure-hub helper, and CLI`** (`hub/src/{server,ensure-hub,cli}.ts` + `bun test` suite).
2. **`02 — omp plugin Extension (`live-push.ts`, subagent guard, inline images, `/live-push-id`)`** (`omp-plugin/` + multi-terminal & busy-turn tests).
3. **`03 — Antigravity plugin (`hooks.json`, Sidecar `agentapi` bridge, `/live-push-id` skill)`** (`antigravity-plugin/` + `agy plugin validate`).
4. **`04 — Windows install script (`scripts/install.ps1`) and live dual-harness smoke tests`** (live `omp` TUI + Antigravity App verification).
5. **`05 — Integrate `live-push` contract into `doc-coedit` (`map.md` / Ticket 03 handoff)`** (once `01`–`04` pass live verification).
