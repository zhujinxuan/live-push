# 02: Core Hub loopback service and detached auto-start (ensure-hub)

**What to build:** A standalone loopback `Hub` service (`127.0.0.1:17321`) and shared detached `ensure-hub` launcher so local callers can authenticate, query live sessions, route a `Wake Request`, and shut down the `Hub` cleanly without per-session ports or stale disk state. See [spec.md](../spec.md) and [GLOSSARY.md](../../../GLOSSARY.md).

**Blocked by:** None (can start immediately)

**Status:** resolved

- [x] Binds strictly to `127.0.0.1` on `LIVE_PUSH_PORT` (default `17321`) with state directory configurable via `LIVE_PUSH_HOME` (default `%USERPROFILE%\.live-push\`).
- [x] Generates a 32-byte random hex Bearer `token` on first startup; restricts the new file via `icacls` before writing the secret. Reused tokens get a protected current-user-only read/write DACL. Writes `hub.json` (`pid`, `port`, `version`, `started_at`) and removes it on graceful shutdown.
- [x] Writes non-secret diagnostics to `hub.log` (never logging `token` or `message` bodies), rotating once to `hub.log.1` when exceeding `1 MiB`.
- [x] Implements `GET /healthz` (unauthenticated) and Bearer-protected `GET /sessions`, `POST /send`, and `POST /internal/shutdown` (returning `401` when unauthorized).
- [x] `GET /sessions` normalizes Windows `file:///` URIs and backslash paths (case-insensitive drive letters, forward slashes, no trailing slash) and matches `?workspace=<path>` against exact or subdirectory `workspace_paths` / `cwd`.
- [x] `WS /register` accepts both HTTP upgrade `Authorization: Bearer` headers and first-frame `{ "type": "auth", "token" }` (closing unauthenticated sockets after `2 s`), runs a `30 s` ping / `60 s` dead-connection timeout, enforces a `64` active WS connection cap, and preempts/closes prior connections on duplicate `Native Session ID` or duplicate `antigravity-worker`.
- [x] `POST /send` returns `400` on malformed JSON, empty `session_id`/`message`, invalid `harness`/`deliver_as`, non-positive `timeout_ms`, or invalid/missing/unreadable/`> 4 MiB`/unsupported-extension `images[]`; returns `404` when unknown, `502` on worker failure, `504` on timeout, and updates `last_active_at` on registration, `session_update`, and successful delivery.
- [x] Shared `ensure-hub` helper resolves runtime in order (`LIVE_PUSH_BUN`/`LIVE_PUSH_HUB_ENTRY` env overrides → `Runtime Manifest` `runtime.json` → `bun` on `PATH`), probes `/healthz` (`500 ms` timeout), spawns detached/windowless on demand, polls up to `3 s`, and exits `0` safely when losing an `EADDRINUSE` race to another `live-push-hub` instance.
- [x] Verified end-to-end via automated `bun test` through the Hub HTTP/WS testing seam (`127.0.0.1:0` + isolated `LIVE_PUSH_HOME`).
