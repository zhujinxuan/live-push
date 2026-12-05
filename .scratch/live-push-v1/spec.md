# `live-push` v1 — Specification

**Status:** ready-for-agent
**Effort:** `live-push` v1
**Date:** 2026-12-06
**Evidence Base:** [live-push-bridge-plugins.md](file:///C:/Users/zhu_j/workspace/workdirs/.agents/skills/doc-coedit/.scratch/doc-coedit-v1/research/live-push-bridge-plugins.md)
**Grilling Record:** [01-resolve-spec-gaps-and-testing-seams.md](issues/01-resolve-spec-gaps-and-testing-seams.md)
**Glossary:** [GLOSSARY.md](../../GLOSSARY.md)
**Hard Policy Constraint:** **`agy acp` is permanently excluded** due to Terms of Service concerns and is never used or relied upon.

---

## Problem Statement

Local developer tools (`doc-coedit`, QGIS helpers, local scripts, and task boards) often need to send a prompt—and optionally local screenshot paths—into a developer's **already-open interactive conversation** in **Antigravity App** or **`omp` (`19.0.1+`)**. Without a unified local wake bridge:

- Callers have to know harness-specific IPC mechanisms, spawn headless subprocesses that lose the user's open interactive context, or resort to disallowed/fragile paths.
- Multiple open `omp` terminals and Antigravity App tabs across different workspaces make deterministic routing hard, especially when subagents spawn child sessions that must never be woken directly.
- Per-process ephemeral listening ports (`port: 0`) scatter stale discovery files across directories and fail when a process crashes or restarts.
- On Windows, GUI-launched processes such as Antigravity Sidecars do not inherit terminal `PATH` entries, and raw Windows CLI wrappers (`.bat`) introduce quoting hazards.

## Solution

`live-push` provides a single, harness-agnostic loopback **Hub** (`127.0.0.1:17321` by default) paired with two thin **Harness Worker** adapters and a CLI:

1. **Reverse outbound registration (`WS /register`):** Active `omp` Top-Level Sessions and the Antigravity App Sidecar connect outbound to one well-known loopback port. Callers always query and send through that single Hub without managing per-session ports or stale session files.
2. **Lazy detached auto-start:** Any Harness Worker or CLI invocation probes the Hub and spawns it detached on demand when needed, using a **Runtime Manifest** written during installation so GUI-launched processes locate the runtime reliably.
3. **Native Session ID routing with strict subagent exclusion:** Every session is addressed strictly by its **Native Session ID**. Both harnesses enforce subagent exclusion before a session becomes visible or accepts a **Wake Request**.
4. **Harness-native delivery:** `omp` receives inline text + `ImageContent` via `pi.sendUserMessage` with idle/busy-aware **Delivery Mode** handling; Antigravity App receives serialized `agentapi send-message` calls with local image paths formatted for `read_file`.

---

## User Stories

1. As a local tool author, I want to query active interactive sessions over a single loopback endpoint, so that I can discover which `omp` or Antigravity App conversations are open for a workspace without scanning process tables or ephemeral port files.
2. As a local tool author, I want to send a Wake Request by Native Session ID without knowing which Harness owns it, so that callers stay harness-agnostic.
3. As a local tool author, I want to attach local image paths (`.png`, `.jpg`, `.jpeg`, `.webp`) to a Wake Request, so that the woken agent can inspect screenshots regardless of whether the target harness accepts inline binary images or local file paths.
4. As an `omp` user with multiple terminals open, I want each Top-Level Session to register automatically with its `cwd` and switch IDs cleanly on `/new` or session resume, so that external tools never route prompts to a stale session ID.
5. As an `omp` user whose agent is mid-turn, I want `"auto"` Wake Requests to queue as `followUp` instead of interrupting tool execution, while waking immediately when idle, so that active work is never corrupted.
6. As an `omp` user using subagents (`task`, `/tan`, `advisor`), I want subagent sessions completely excluded from the Hub, so that external callers can never hijack or inject messages into child tasks.
7. As an Antigravity App user, I want my active top-level conversation announced quickly without slowing down or breaking my normal turns, so that hooks remain invisible to my interactive latency.
8. As an Antigravity App user who opened a conversation before the Hub restarted or before a 24-hour cache window expired, I want a Wake Request carrying my Native Session ID to verify my conversation on demand and still deliver, so that I do not have to reopen my chat.
9. As an Antigravity App user running multiple conversations or receiving bursty Wake Requests, I want deliveries serialized per Native Session ID, so that concurrent `agentapi` calls do not race each other.
10. As a user of either harness, I want a `/live-push-id` command/skill inside my active chat, so that I can copy my Native Session ID and verify Hub connectivity in one step.
11. As a Windows laptop user who sleeps and wakes my machine or leaves idle terminals open for days, I want the Hub to stay purely in memory, prune dead half-open WebSockets via heartbeat, and cap runaway connections without evicting healthy idle sessions, so that long-lived sessions never leak resources.
12. As a security-conscious local user, I want the Hub bound strictly to `127.0.0.1` with a user-private Bearer token and non-secret logs, so that other local users or network peers cannot inspect or drive my AI sessions.
13. As a Windows user installing `live-push`, I want one install script to link the `omp` plugin, link/install the Antigravity plugin, record the runtime paths, and print the one-time Sidecar enablement instruction without modifying my Antigravity `config.json` automatically, so that my existing permissions and settings stay safe.
14. As an operator or developer, I want `live-push ensure`, `status`, `stop`, `list`, and `send` CLI commands, so that I can inspect, control, and script the bridge directly from PowerShell.

---

## Implementation Decisions

### 1. Repository Layout & Global Runtime Wiring

- **Single source-of-truth modules:**
  - **Hub & CLI (Bun, zero external npm dependencies):** HTTP/WS server, shared `ensure-hub` probe/detached-spawn helper, and `live-push` CLI.
  - **Antigravity App Plugin (zero-dependency Node ESM on bundled Node `v24.22.0`):** plugin manifest, `hooks.json` + `announce` command, `/live-push-id` skill, and Sidecar worker wrapping `agentapi`.
  - **`omp` Plugin (Bun TypeScript Extension):** in-process Extension subscribing to session lifecycle events and registering `/live-push-id`.
  - **Installer (`scripts/install.ps1`):**
    - Links the `omp` plugin via `omp plugin link`.
    - Links/installs the Antigravity plugin into `~/.gemini/config/plugins/live-push/`.
    - Writes `%USERPROFILE%\.live-push\runtime.json` (the **Runtime Manifest**).
    - Reinforces user-private ACLs on `%USERPROFILE%\.live-push\token` if it exists.
    - Prints the one-time instruction to enable `sidecars["live-push/bridge"].enabled = true` in `~/.gemini/config/config.json`. Agents and install scripts **never** hand-edit `~/.gemini/config/config.json`.

### 2. Runtime State Directory, Security & Logging

- **State directory:** `%USERPROFILE%\.live-push\` (overridable via `LIVE_PUSH_HOME` for isolated automated tests).
  - `token`: 32-byte random hex Bearer secret generated lazily on first Hub startup (if absent). On Windows, the Hub (and `install.ps1`) locks permissions via `icacls` by removing inherited ACEs and granting read/write access solely to the current user account.
  - `runtime.json`: `{ "bun_path": "<abs-path-to-bun>", "hub_entry": "<abs-path-to-server-ts>", "updated_at": "<iso8601>" }`.
  - `hub.json`: `{ "pid": 1234, "port": 17321, "version": "1.0.0", "started_at": "<iso8601>" }`, written on Hub start and removed cleanly on graceful shutdown.
  - `hub.log`: Bounded diagnostic log capped at `1 MiB`; upon exceeding `1 MiB`, rotates once to `hub.log.1` (overwriting any previous `hub.log.1`). **Never** logs `token` values or `message` bodies.
- **Network binding:** Strictly `127.0.0.1` on port `17321` (overridable via `LIVE_PUSH_PORT`). Never binds `0.0.0.0`.
- **Auth requirement:** Every HTTP route except `GET /healthz` requires `Authorization: Bearer <token>`. Unauthorized requests return `401 { "ok": false, "error": "unauthorized" }`.

### 3. Lazy Detached Auto-Start & Runtime Resolution

- **Runtime lookup order in `ensure-hub`:**
  1. Explicit environment overrides (`LIVE_PUSH_BUN`, `LIVE_PUSH_HUB_ENTRY`).
  2. `%USERPROFILE%\.live-push\runtime.json` (respecting `LIVE_PUSH_HOME`).
  3. Fallback to `bun` resolved from `PATH`.
- **Auto-start flow:**
  1. Probe `GET http://127.0.0.1:<port>/healthz` (`500 ms` timeout). If `ok: true` and `service === "live-push-hub"`, return immediately.
  2. Otherwise spawn `<bun_path> <hub_entry>` with `detached: true`, `windowsHide: true`, `stdio: "ignore"`, and `.unref()`, then poll `/healthz` for up to `3 s`.
- **Startup race safety:** If two workers launch the Hub simultaneously, the loser catches `EADDRINUSE`, probes `/healthz` to confirm `"service": "live-push-hub"`, and exits `0`.
- **Process independence:** Closing Antigravity App leaves `omp` sessions connected; closing `omp` terminals leaves Antigravity App connected.

### 4. In-Memory Session Store, Heartbeat, Preemption & Limits

- **Zero synthetic persistence:** Active sessions live strictly in Hub memory (never written to disk). When the Hub restarts, live `omp` Extensions reconnect via exponential backoff (`500 ms → 5 s`) and Antigravity sessions recover via **On-Demand Verification** and throttled `PreInvocation` **Session Announce** calls.
- **WebSocket heartbeat:** The Hub sends protocol-level WebSocket `ping` frames every `30 s` and terminates/removes any connection whose `pong` (or incoming frame) is silent for `60 s`, ensuring idle Windows sessions stay alive indefinitely while dead half-open sockets are purged within a minute.
- **Runaway safety caps:**
  - Maximum `64` concurrent active WebSocket connections on `WS /register` (excess connections are rejected with close code/log entry).
  - Maximum `256` cached Antigravity sessions in memory; exceeding `256` evicts the least-recently-active (`last_active_at`) entry (LRU).
- **Antigravity TTL & eviction:** Cached Antigravity sessions expire after `24 h` without activity (`announce`, `send`, or registration), and are evicted immediately whenever metadata verification or `send-message` confirms the conversation no longer exists or is not a **Top-Level Session**.
- **Duplicate WS preemption:** If a new `omp-session` connects with an already-active `session_id`, or a new `antigravity-worker` connects while one is already active, the Hub **accepts the new socket and closes the previous socket** (`1000`/`4000`) so half-open reconnects never lock out recovery.
- **`last_active_at` updates:** Updated on initial registration, `session_update`, successful Antigravity `announce` verification, and successful `POST /send` delivery (no extra per-turn activity WS frames).

### 5. Native `session_id` Ownership & Subagent Exclusion

- **`omp` (`19.0.1+`) multi-signal subagent guard:**
  - Empirical inspection of live `omp 19.0.1` extensions shows `ctx.agent.kind` is not guaranteed on `ExtensionContext`. Therefore, an `omp` Extension **skips connecting completely** if any of the following hold:
    - `ctx?.agentKind === "sub"` or `ctx?.agent?.kind === "sub"`,
    - `Boolean(ctx.sessionManager?.getHeader()?.parentSession)`,
    - the session transcript file path is nested under another session's folder (`<parentRoot>/<child>.jsonl`), or
    - a root `SessionManager` instance is already registered for the current process/pane and `ctx.sessionManager` differs from that root instance.
  - Native `session_id` is read from `ctx.sessionManager.getSessionId()`.
- **Antigravity App subagent guard:**
  - Native `session_id` is `conversationId` from `SessionStart` / `PreInvocation` hook stdin JSON (or `ANTIGRAVITY_CONVERSATION_ID` inside interactive turns).
  - The Hub never admits an Antigravity session until the Sidecar verifies via `agentapi get-conversation-metadata <id>` that `parentConversationId === ""` and `nestingDepth === 0`.

### 6. Hub HTTP API Contract

All routes except `GET /healthz` require `Authorization: Bearer <token>`.

- **`GET /healthz`** → `200`:
  ```json
  { "ok": true, "service": "live-push-hub", "version": "1.0.0", "pid": 1234, "port": 17321 }
  ```
- **`GET /sessions`** (optional `?workspace=<path>&harness=antigravity|omp`) → `200`:
  ```json
  {
    "sessions": [
      {
        "harness": "omp",
        "session_id": "...",
        "cwd": "C:/Users/...",
        "workspace_paths": ["C:/Users/..."],
        "title": "...",
        "pid": 1234,
        "last_active_at": "2026-12-06T01:00:00.000Z"
      }
    ]
  }
  ```
  - Only **verified** Top-Level Sessions appear (`pending` Antigravity announces are hidden until metadata verification succeeds).
  - **Windows workspace path normalization:** Normalize both query `workspace` and session `workspace_paths`/`cwd` by converting `file:///c:/...` URIs and `C:\...` paths into lowercase drive-letter, forward-slash paths with no trailing slash (except drive root `c:/`). A session matches `?workspace=<q>` when any normalized entry in `workspace_paths` or `cwd` equals `<q>` **or** is a subdirectory of `<q>` (`entry.startsWith(q + "/")`).
- **`POST /send`**:
  - Request body:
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
    (`harness`, `title`, `images`, `deliver_as` [default `"auto"`], and `timeout_ms` [default `10000`, positive integer] are optional.)
  - **Validation (`400`):** Before routing, validate JSON syntax, non-empty `session_id`, non-empty `message`, valid `harness` (`"omp" | "antigravity"` if provided), valid `deliver_as` (`"auto" | "followUp" | "steer" | "aside"`), positive `timeout_ms`, and every `images[]` entry (readable regular file, extension in `.png | .jpg | .jpeg | .webp` case-insensitive, size `<= 4 MiB`). Any failure returns `400 { "ok": false, "error": "invalid_request", "detail": "..." }`.
  - **Routing & Cold-Start / Pending Race Resolution:**
    1. If `session_id` has an active `omp-session` WS (and `harness` is omitted or `"omp"`), dispatch over that WS.
    2. If `session_id` is currently `pending` async announce verification (and `harness` is omitted or `"antigravity"`), **await the in-flight verification** (bounded by `timeout_ms`). If verified top-level, proceed; if non-top-level or missing, evict and return `404`.
    3. If `session_id` is cached as `antigravity` (and `harness` is omitted or `"antigravity"`): if `antigravity-worker` is offline, return `409`; otherwise dispatch to `antigravity-worker`.
    4. If `session_id` is absent from cache:
       - If `harness === "omp"`: return `404 session_not_found`.
       - If `harness === "antigravity"` and `antigravity-worker` is offline: return `409 harness_worker_offline`.
       - If `harness` is omitted and `antigravity-worker` is offline: return `404 session_not_found`.
       - If `antigravity-worker` is online (with `harness` omitted or `"antigravity"`): perform **On-Demand Verification** (`metadata` request to `antigravity-worker`, bounded by remaining `timeout_ms`). If top-level, cache the session and dispatch; otherwise return `404 session_not_found`.
  - Responses:
    - `200`: `{ "ok": true, "request_id": "...", "harness": "...", "session_id": "...", "delivery": "prompt|followUp|steer|aside|agentapi" }`
    - `400`: `{ "ok": false, "error": "invalid_request", "detail": "..." }`
    - `401`: `{ "ok": false, "error": "unauthorized" }`
    - `404`: `{ "ok": false, "error": "session_not_found" }`
    - `409`: `{ "ok": false, "error": "harness_worker_offline" }`
    - `502`: `{ "ok": false, "error": "delivery_failed", "detail": "..." }`
    - `504`: `{ "ok": false, "error": "timeout" }`
- **`POST /internal/announce`**:
  - Request body: `{ "session_id": "<conversationId>", "workspace_paths": [...], "cwd": "..." }`.
  - Validates input (`400` on missing `session_id`), records/refreshes the entry in memory (`pending` if not yet verified), schedules background metadata verification via `antigravity-worker` (coalescing concurrent verifies for the same `session_id`), and **returns `202 { "ok": true, "status": "pending|verified" }` immediately** without blocking on `agentapi`.
  - If verification reveals `nestingDepth > 0` or `parentConversationId !== ""` or missing conversation, the entry is discarded immediately. If `antigravity-worker` is currently offline, the entry stays `pending` (not listed in `GET /sessions`) and verifies on worker connect or `POST /send`.
- **`POST /internal/shutdown`**:
  - Returns `200 { "ok": true }`, closes active WebSocket connections cleanly, removes `hub.json`, and exits `0` promptly after flushing the response.

### 7. Outbound Worker WebSocket (`WS /register`)

- **Dual Authentication:**
  - The Hub accepts **either** `Authorization: Bearer <token>` on the HTTP upgrade request **or** an initial JSON text frame `{ "type": "auth", "token": "<token>" }` sent within `2 s` of connection open. If header auth is absent/invalid and no valid `auth` frame arrives within `2 s`, the Hub closes the socket (`4001` unauthorized).
  - Official clients (`omp-plugin` and `antigravity-plugin` Sidecar) authenticate via **first-frame `auth`** by default for zero-dependency portability across Node/Bun `WebSocket` runtimes.
- **`omp` Extension (`role: "omp-session"`):**
  - Sends `{ "type": "register", "role": "omp-session", "session_id": "...", "cwd": "...", "pid": 1234, "title": "..." }`.
  - Sends `{ "type": "session_update", "session_id": "...", "cwd": "...", "title": "..." }` on `session_switch` / `session_clear`; Hub atomically replaces the old `session_id` key with the new one on that connection.
  - Receives `{ "type": "send", "request_id": "...", "session_id": "...", "message": "...", "images": [...], "deliver_as": "..." }` → replies `{ "type": "ack", "request_id": "...", "ok": true|false, "delivery": "prompt|followUp|steer|aside", "error": "..." }`.
- **Antigravity Sidecar (`role: "antigravity-worker"`):**
  - Sends `{ "type": "register", "role": "antigravity-worker", "pid": 1234 }`.
  - Receives `{ "type": "metadata", "request_id": "...", "session_id": "..." }` → replies `{ "type": "metadata_result", "request_id": "...", "ok": true|false, "is_top_level": true|false, "workspace_paths": [...], "project_id": "...", "error": "..." }`.
  - Receives `{ "type": "send", "request_id": "...", "session_id": "...", "title": "...", "message": "...", "images": [...] }` → replies `{ "type": "ack", "request_id": "...", "ok": true|false, "delivery": "agentapi", "error": "..." }`.

### 8. Per-Harness Delivery & Hook Behavior

- **`omp` Extension:**
  - Uses `ctx.setTimeout` / `ctx.setInterval` and `try/catch` around all async WS/fetch logic so unhandled rejections never tear down the `omp` TUI.
  - Reconnects with exponential backoff (`500 ms → 5 s`) and calls `ensureHub()` when connection refuses; closes WebSocket cleanly on `session_shutdown`.
  - **Images:** Reads validated image files from `images[]` and builds `(TextContent | ImageContent)[]` blocks (`{ type: "image", data: base64, mimeType }`) alongside `{ type: "text", text: message }` for `pi.sendUserMessage(blocks, options)`.
  - **Delivery Mode semantics:**
    - `"auto"`: when `ctx.isIdle()` is `true`, **omit `deliverAs`** (starts a new turn immediately, reporting `delivery: "prompt"`); when `ctx.isIdle()` is `false`, pass `deliverAs: "followUp"`. Always sets `attribution: "agent"`.
    - Explicit `"followUp"`, `"steer"`, or `"aside"`: forwarded verbatim to `pi.sendUserMessage` with `attribution: "agent"` (respecting `omp` native behavior where `"followUp"` / `"steer"` queue without starting a turn if idle).
- **Antigravity Sidecar:**
  - Invokes `execFile(process.env.ANTIGRAVITY_AGENTAPI_EXE, ['agentapi', ...])` when `ANTIGRAVITY_AGENTAPI_EXE` is set (never omitting `'agentapi'`, avoiding `.bat` shell-quoting hazards), falling back to `'agentapi'` otherwise.
  - Appends `images[]` absolute paths to the prompt body with a one-line instruction to inspect them via `read_file`.
  - Serializes `agentapi send-message` calls per `session_id` through an in-memory FIFO queue. If `agentapi` reports the conversation no longer exists, the Sidecar returns an error ack and the Hub evicts the session.
- **Antigravity Lifecycle Hook (`hooks.json` + `announce.mjs`):**
  - Registered on `SessionStart` and `PreInvocation`.
  - Always announces on `SessionStart`. On `PreInvocation`, maintains a tiny per-user cache file (under `%USERPROFILE%\.live-push\`) keyed by `(conversationId, hub_pid)`: if the same `conversationId` was announced successfully to the same live Hub `pid` within the last `60 s`, exits immediately without making an HTTP call.
  - Uses a `<100 ms` HTTP timeout, swallows all errors (Hub offline, missing token, timeout), and **always exits `0`**.

### 9. CLI & In-Session Helpers

- **`/live-push-id`:**
  - `omp`: `pi.registerCommand("live-push-id", ...)` displaying native `session_id`, Hub connection state, and `127.0.0.1:<port>`.
  - Antigravity: `skills/live-push-id/SKILL.md` instructing the agent to surface `ANTIGRAVITY_CONVERSATION_ID` (or hook-recorded ID) and Hub status.
- **`live-push` CLI:**
  - `live-push ensure` — ensures Hub is running via `ensureHub()`, prints status JSON/summary.
  - `live-push status` — queries `/healthz` and `/sessions` summary.
  - `live-push stop` — calls authenticated `POST /internal/shutdown`; on timeout or failure, verifies `/healthz` `pid` and `"service": "live-push-hub"` before terminating the PID and removing `hub.json`.
  - `live-push list [--workspace <path>] [--harness omp|antigravity] [--json]`
  - `live-push send <session_id> <message> [--harness omp|antigravity] [--image <path>]... [--title <title>] [--deliver auto|followUp|steer|aside] [--timeout <ms>]`

---

## Testing Decisions

Tests must verify **external protocol and lifecycle behavior** rather than private helper functions or internal data structures.

1. **Hub HTTP/WS Seam (`bun test`):**
   - Spawn/run the real Hub bound to `127.0.0.1:0` with an isolated `LIVE_PUSH_HOME` temp directory.
   - Verify: Bearer auth rejection (`401`), `WS /register` dual auth (upgrade header + first-frame auth + `2 s` unauthenticated close), `EADDRINUSE` concurrent `ensureHub()` race safety, `30 s / 60 s` heartbeat timeout eviction (using configurable short test intervals on the Hub constructor/options), duplicate WS preemption, `400` input/image validation, `404` vs `409` routing semantics, `504` timeout, `POST /internal/announce` `202` + async verify + subagent rejection, in-flight `pending` await on `/send`, On-Demand Verification cold-start, Windows workspace normalization/subdirectory matching, and `POST /internal/shutdown` / `live-push stop`.
2. **`omp` Extension Seam (`bun test`):**
   - Run the real Hub against the real `omp-plugin` Extension wired to a lightweight **fake `ExtensionAPI` / `ExtensionContext` harness** (`isIdle`, `sendUserMessage`, lifecycle event emitters, `sessionManager` mock).
   - Verify: subagent filtering across all guard signals (`agentKind`, `agent.kind`, `parentSession`, nested path, non-root `SessionManager`), idle vs. busy `"auto"` delivery, explicit `deliver_as` passthrough, inline base64 `ImageContent` attachment, atomic `session_update` replacement on `session_switch` / `session_clear`, and reconnect after Hub restart.
3. **Antigravity Sidecar & Hook Seam (`bun test` / Node):**
   - Run the real Hub against the real `antigravity-plugin` Sidecar and `announce.mjs` hook with a **fake `agentapi` executable** (`ANTIGRAVITY_AGENTAPI_EXE` pointing to a test shim binary/script) and isolated `LIVE_PUSH_HOME`.
   - Verify: `SessionStart` announce + `PreInvocation` 60s throttle (and cache invalidation when Hub PID changes), hook always exiting `0` when Hub is down/slow, async metadata verification excluding `nestingDepth > 0`, On-Demand Verification cold-start recovery, per-`session_id` FIFO send ordering, `images[]` prompt path appending, and stale session eviction when `agentapi` fails with missing conversation.
4. **Live Windows Smoke Verification (post-build manual check):**
   - Real `omp 19.0.1` TUI idle wake, busy `followUp` wake with `.png`, and `/task` subagent exclusion.
   - Real Antigravity App open conversation wake with `.png` inspected via `read_file`, plus subagent exclusion (`nestingDepth > 0`).
   - Detached Hub auto-start with no console window flash.

---

## Out of Scope

- **`agy acp`:** Permanently excluded due to Terms of Service concerns.
- **`doc-coedit` integration (formerly preview Ticket 05):** Wiring `live-push` into external `doc-coedit` docs/code belongs in the `doc-coedit` repository after `live-push` v1 is verified.
- **LLM orchestration or prompt logic:** Callers own prompt content and structured file writeback contracts.
- **Persistent/synthetic session database:** No disk-persisted session store; sessions exist only while live in Hub memory.
- **Non-loopback networking:** No `0.0.0.0`, LAN, WAN, TLS tunnel, or remote relay support.
- **Automatic editing of `~/.gemini/config/config.json`:** Sidecar enablement remains a documented manual step for the user.

---

## Further Notes

- This specification supersedes `.scratch/live-push-v1/spec-live-push.md`.
- Once approved, run `/to-tickets` against this spec to generate vertical-slice implementation tickets under `.scratch/live-push-v1/issues/` starting from `02` (preserving `01-resolve-spec-gaps-and-testing-seams.md` as the resolved grilling record).
