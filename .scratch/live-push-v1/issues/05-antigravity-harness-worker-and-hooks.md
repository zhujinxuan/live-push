# 05: Antigravity Harness Worker, Session Announce hook, On-Demand Verification, and /live-push-id skill

**What to build:** The end-to-end Antigravity App vertical slice spanning Hub-side `Session Announce` / `On-Demand Verification` / cache eviction and the zero-dependency Node ESM Antigravity plugin (Sidecar `Harness Worker`, lifecycle hook, and `/live-push-id` skill), with `agy acp` permanently excluded. See [spec.md](../spec.md) and [GLOSSARY.md](../../../GLOSSARY.md).

**Blocked by:** 02 — Core Hub loopback service and detached auto-start (ensure-hub)

**Status:** resolved

- [x] `Hub` implements `POST /internal/announce` (`202` immediate response, async metadata check via `antigravity-worker`, hidden `pending` state in `GET /sessions`, coalesced concurrent checks, immediate discard if `nestingDepth > 0` or `parentConversationId !== ""` or missing conversation).
- [x] `Hub` implements `On-Demand Verification` and `pending` race handling on `POST /send`: awaits in-flight `pending` verify bounded by `timeout_ms`; on cache miss with `harness` omitted or `"antigravity"` and online worker, verifies metadata before admitting and sending; enforces `24 h` inactivity TTL + `256` LRU cap + immediate eviction on missing/non-top-level failure; returns `404` when `harness` is omitted and worker is offline vs `409` when target is known `antigravity` and worker is offline.
- [x] Antigravity Sidecar (`sidecar.json` with `"command": "node"`, `"restart_policy": "always"`, zero npm deps on bundled Node `v24.22.0`) calls `ensureHub()`, authenticates `WS /register` via first-frame `auth`, reconnects with backoff, answers `metadata` via `agentapi get-conversation-metadata`, serializes `agentapi send-message` per `Native Session ID` in an in-memory FIFO queue, appends `images[]` paths with a `read_file` instruction, and uses `execFile(ANTIGRAVITY_AGENTAPI_EXE, ['agentapi', ...])` when set (falling back to `'agentapi'`).
- [x] Antigravity lifecycle hook (`hooks.json` on `SessionStart` + `PreInvocation`) reads `conversationId` / `workspacePaths` / `cwd` from stdin JSON, posts `Session Announce` under a `<100 ms` timeout, applies a `60 s` local throttle on `PreInvocation` keyed on `(conversationId, hub_pid)`, swallows all errors, and always exits `0`.
- [x] Includes `/live-push-id` for the current Antigravity `conversationId` and `Hub` status; `agy plugin validate antigravity-plugin --strict` passed (one skill, hook, and Sidecar).
- [x] Verified end-to-end via automated tests through the Antigravity Sidecar & Hook testing seam (real `Hub` + fake `agentapi` executable shim via `ANTIGRAVITY_AGENTAPI_EXE`).
