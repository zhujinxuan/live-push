# 01 — Resolve live-push v1 spec gaps, edge contracts, and testing seams

**Type:** grilling
**Status:** resolved
**Blocked by:** None (can start immediately)
**Labels:** wayfinder:grilling, ready-for-human
**Spec:** [spec.md](../spec.md) (supersedes `spec-live-push.md`)
**Evidence Base:** [live-push-bridge-plugins.md](file:///C:/Users/zhu_j/workspace/workdirs/.agents/skills/doc-coedit/.scratch/doc-coedit-v1/research/live-push-bridge-plugins.md)

HITL decision ticket: requires live grilling with the user (`grilling` + `domain-modeling`). Set `Status: claimed` before starting work.

## Question

What concrete protocol boundaries, lifecycle semantics, Windows discovery rules, error contracts, and automated testing seams must be settled in `live-push` v1 before promoting [spec-live-push.md](../spec-live-push.md) into the canonical `.scratch/live-push-v1/spec.md` (`Status: ready-for-agent`) for `/to-tickets` and `/implement-spec`?

## Unresolved decisions (this ticket)

1. **Antigravity session cold-start & expiration lifecycle**
   - On-demand `agentapi get-conversation-metadata` fallback on `POST /send` when Hub cache misses (e.g., Hub restarted or conversation opened before plugin/Hub started, while `session_id` was obtained via `/live-push-id`) vs. strict `404`.
   - Session TTL / eviction / stale cleanup policy in Hub memory for closed or inactive Antigravity conversations.

2. **`POST /internal/announce` async verification vs. `<100 ms` hook budget**
   - Immediate `202` + async Sidecar verification (`agentapi get-conversation-metadata` checking `parentConversationId === ""` and `nestingDepth === 0`) vs. synchronous check.
   - Visibility in `GET /sessions` and behavior of `POST /send` while verification is `pending` or when `antigravity-worker` is not yet connected.
   - Guarantee that the hook script always exits `0` and never blocks or errors user turns in Antigravity App.
   - `SessionStart` vs. `PreInvocation` invocation/throttling strategy to avoid redundant announce calls on every turn.

3. **Sidecar zero-dependency `WS /register` authentication**
   - First-frame `{ "type": "auth", "token": "..." }` (with short auth timeout) vs. HTTP upgrade `Authorization: Bearer <token>` header (or supporting both) to guarantee compatibility across Antigravity's bundled Node runtime without external `ws` dependencies.

4. **Windows runtime discovery & workspace path normalization**
   - Removing hardcoded repo/Bun paths from `ensure-hub.ts` (e.g., `%USERPROFILE%\.live-push\runtime.json` written by `scripts/install.ps1` with `bun_path` and `hub_entry` so GUI-launched Antigravity Sidecar finds `bun` even when `PATH` lacks user terminal entries).
   - Canonical Windows path matching rules for `GET /sessions?workspace=<path>` (`file:///c:/...` vs. `C:\...`, case-insensitivity, trailing slashes, exact vs. prefix/ancestor matching).

5. **CLI lifecycle, error codes, reconnect preemption, and security/log bounds**
   - `live-push stop` mechanism (`/internal/shutdown` authenticated endpoint vs. `hub.json` PID kill verified against `/healthz` `pid` + `service`).
   - Missing HTTP error codes: `400` for malformed payload, empty `message`, missing/unreadable/invalid-extension/`> 4 MiB` image vs. `502`, and `404` vs. `409` when `harness` is omitted and `antigravity-worker` is offline.
   - Duplicate WS registration preemption for the same `session_id` or a second `antigravity-worker` (replace old vs. reject new).
   - `last_active_at` update triggers (register / send / announce / `omp` `agent_end`?).
   - Windows user-private ACL method for `%USERPROFILE%\.live-push\token` and exact size cap/rotation rule for `hub.log`.

6. **`omp` Extension session lifecycle details**
   - Atomic replacement of the old `session_id` on `session_switch` / `session_clear` (ensuring the old ID disappears immediately from Hub state).
   - Explicit `deliver_as` behavior when idle vs. busy (`"followUp"` / `"steer"` / `"aside"` vs. `"auto"`).

7. **Testing seams & v1 scope boundary (for `/to-spec` readiness)**
   - Highest-level automated test seams for Hub + `omp` Extension (fake `ExtensionAPI` harness against real Hub) + Antigravity Sidecar/hooks (fake `agentapi` executable against real Hub).
   - Moving `doc-coedit` integration (preview Ticket 05) to Out of Scope for this repo.
   - Standardizing the canonical spec path to `.scratch/live-push-v1/spec.md`.

## Agent-owned fact checks (verify before/during grilling, do not ask user)

- [x] Verify `omp 19.0.1` `ExtensionContext` exact property for subagent detection (verified in `C:\Users\zhu_j\.omp\agent\extensions\orca-agent-status.ts`): `ctx.agent.kind` is NOT guaranteed on `omp 19.0.1`; live extensions guard via `ctx?.agentKind === "sub"` (optional; also check `ctx?.agent?.kind === "sub"` defensively), `Boolean(ctx.sessionManager?.getHeader()?.parentSession)`, nested task transcript path (`<root>/<child>`), and root `SessionManager` instance identity (task children own a different `SessionManager` instance in the same process).
- [x] Verify Antigravity App bundled Node runtime version and `WebSocket` header support inside Sidecars (verified via `ELECTRON_RUN_AS_NODE=1 Antigravity.exe`): Node `v24.22.0` with native global `WebSocket` (`typeof WebSocket === "function"`).

## Scope and constraints

- **Hard constraint:** `agy acp` is permanently excluded due to Terms of Service concerns; never hand-edit `~/.gemini/config/config.json` from an agent turn.
- **Resolution workflow:** Append settled decisions under `## Answer`, set `Status: resolved`, update/write `.scratch/live-push-v1/spec.md` (`Status: ready-for-agent`), and record domain terms/ADRs lazily per [domain.md](../../../docs/agents/domain.md).

## Answer

All open design questions (**Q1–Q9**) were settled with the user across Rounds 1–2 and captured in [GLOSSARY.md](../../../GLOSSARY.md) and [spec.md](../spec.md):

### Q1 — Antigravity session cold-start & expiration lifecycle
- **On-Demand Verification on cache miss:** When `POST /send` targets a `session_id` absent from Hub memory, `harness` is `"antigravity"` or omitted, and an `antigravity-worker` is connected, the Hub asks the worker to run `agentapi get-conversation-metadata <session_id>`. If top-level (`parentConversationId === ""` and `nestingDepth === 0`), the Hub admits and caches the session, then delivers the message.
- **Expiration & eviction:** Cached Antigravity sessions expire after a **24-hour inactivity TTL** (no announce or successful send) and are **immediately evicted** whenever metadata verification or delivery confirms the conversation no longer exists or is non-top-level.

### Q2 — `POST /internal/announce` async verification & Hook policy
- **Immediate `202 Accepted`:** `POST /internal/announce` validates the payload, enqueues/triggers asynchronous metadata verification via the connected `antigravity-worker`, and returns `202` immediately. Unverified (`pending`) sessions stay hidden from `GET /sessions`; subagents are discarded.
- **Hook safety & throttling:** `hooks/announce.mjs` operates under a `<100 ms` HTTP timeout, swallows all errors/timeouts, and **always exits `0`** so user turns are never blocked. It always announces on `SessionStart` and applies a **60-second local throttle** on `PreInvocation` keyed on `(conversationId, hub_pid)` (so Hub restarts/PID changes re-announce promptly without per-turn overhead).

### Q3 — Zero-dependency `WS /register` authentication
- **Dual auth on Hub, first-frame default on clients:** The Hub accepts either `Authorization: Bearer <token>` on the HTTP upgrade request or an initial WebSocket text frame `{ "type": "auth", "token": "<token>" }` (closing unauthenticated sockets after a `2 s` timeout). Both official plugins (`omp-plugin` and `antigravity-plugin` Sidecar) use **first-frame auth** by default so they remain zero-dependency and portable across Node/Bun `WebSocket` implementations.

### Q4 — Windows runtime discovery & workspace path normalization
- **Runtime Manifest (`runtime.json`):** `ensure-hub` never hardcodes machine-specific source or `bun` paths. `scripts/install.ps1` writes `%USERPROFILE%\.live-push\runtime.json` with `{ "bun_path", "hub_entry" }`. Resolution order is: explicit env overrides (`LIVE_PUSH_BUN`, `LIVE_PUSH_HUB_ENTRY`) → `runtime.json` → `bun` on `PATH`.
- **Canonical Windows path matching (`GET /sessions?workspace=<path>`):** Normalize `file:///c:/...` URIs and `C:\...` paths to lowercase drive letter, forward slashes, and no trailing slash. A session matches if any of its `workspace_paths` or its `cwd` equals the query path **or** is a subdirectory of the query path.

### Q5 — `live-push stop`, connection limits, heartbeat, preemption & `400` validation
- **`live-push stop`:** Calls authenticated `POST /internal/shutdown` first for graceful exit and `hub.json` cleanup; on timeout/failure, verifies `/healthz` reports matching `pid` and `"service": "live-push-hub"` before terminating the process.
- **Duplicate WS preemption:** Re-registering an existing `session_id` or connecting a second `antigravity-worker` preempts and closes the prior WebSocket connection.
- **Client validation (`400`):** Malformed JSON, missing/empty `message`, invalid `deliver_as`, or invalid/missing/unreadable/`> 4 MiB`/unsupported-extension `images[]` paths return `400` immediately rather than `502`.
- **Pure in-memory state + heartbeat + safety caps:** No synthetic session state is persisted to disk (live `omp` sessions reconnect in `500 ms → 5 s`; Antigravity recovers via On-Demand Verification and throttled `PreInvocation`). Hub runs a **30 s WebSocket `ping` / 60 s dead-connection timeout** to purge half-open sockets, and enforces generous runaway caps (**64 active WS connections**, **256 cached Antigravity sessions** with LRU eviction).

### Q6 — v1 scope boundary & highest-level testing seams
- **Out of Scope:** External `doc-coedit` integration (former preview Ticket 05) is out of scope for this repo; the canonical spec lives at `.scratch/live-push-v1/spec.md`.
- **Three high-level automated testing seams (external behavior only):**
  1. **Hub HTTP/WS seam:** Real Hub on `127.0.0.1:0` with isolated `LIVE_PUSH_HOME`.
  2. **`omp` Extension seam:** Real Hub + fake `ExtensionAPI` / `ExtensionContext` harness.
  3. **Antigravity Sidecar & Hook seam:** Real Hub + fake `agentapi` executable shim.

### Q7 — Omitted `harness` errors & `pending` race handling
- **Omitted `harness` cache miss with offline worker:** `POST /send` returns `404 session_not_found`. `409 harness_worker_offline` is returned only when the target is known to be `antigravity` (either explicit `harness: "antigravity"` or cached as `antigravity` while the worker is offline).
- **In-flight `pending` race:** If `POST /send` targets a `session_id` currently undergoing async announce verification, the Hub awaits the in-flight verification (bounded by `timeout_ms`) before deciding whether to deliver or reject.

### Q8 — `last_active_at`, Windows `token` ACL & `hub.log` bounds
- **`last_active_at`:** Updated on session registration, `session_update`, successful `announce` verification, and successful `POST /send` delivery (no extra idle/turn WS traffic).
- **Security & log bounds:** Hub restricts `%USERPROFILE%\.live-push\token` on Windows using `icacls` (inheritance removed, current-user read/write only; reinforced by `scripts/install.ps1`). `hub.log` rotates once at **`1 MiB`** (`hub.log.1`, overwriting older backup) and never logs `token` or message contents.

### Q9 — `omp` session switching & explicit `deliver_as` semantics
- **Atomic `session_update`:** On `session_switch` / `session_clear`, Hub atomically replaces the old `session_id` on that WS connection with the new `session_id` so stale IDs never linger in `GET /sessions`.
- **Explicit `deliver_as` passthrough:** `"auto"` omits `deliverAs` when `ctx.isIdle()` is `true` (starts turn immediately) and passes `"followUp"` when `false`. Explicit `"followUp"`, `"steer"`, and `"aside"` are forwarded verbatim to `pi.sendUserMessage` (noting that `"followUp"` / `"steer"` while idle queue without starting a turn in `omp`).

