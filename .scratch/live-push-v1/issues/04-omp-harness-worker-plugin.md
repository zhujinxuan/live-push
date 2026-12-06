# 04: omp Harness Worker plugin and /live-push-id command

**What to build:** An installable `omp` (`19.0.1+`) plugin Extension acting as a `Harness Worker` so every `Top-Level Session` in `omp` registers with the `Hub`, switches its `Native Session ID` atomically, accepts incoming `Wake Request` prompts with inline images and busy-turn-safe `Delivery Mode`, and exposes `/live-push-id`—while completely excluding all subagent sessions. See [spec.md](../spec.md) and [GLOSSARY.md](../../../GLOSSARY.md).

**Blocked by:** 02 — Core Hub loopback service and detached auto-start (ensure-hub)

**Status:** resolved

- [x] Packaged as an `omp` plugin (`package.json` with `omp.extensions`) loadable via `omp plugin link`.
- [x] Enforces the multi-signal `Top-Level Session` guard before calling `ensureHub()` or opening `WS /register`: skips completely if `ctx?.agentKind === "sub"`, `ctx?.agent?.kind === "sub"`, `Boolean(ctx.sessionManager?.getHeader()?.parentSession)`, nested task transcript path (`<parentRoot>/<child>.jsonl`), or non-root `SessionManager` instance in the same pane/process.
- [x] Calls `ensureHub()` on startup/reconnect failure, authenticates `WS /register` via first-frame `{ "type": "auth", "token" }`, registers as `omp-session` with `ctx.sessionManager.getSessionId()`, reconnects with `500 ms → 5 s` exponential backoff, uses host-managed timers + `try/catch` around async I/O, and closes cleanly on `session_shutdown`.
- [x] Emits `session_update` on `session_switch` / `session_clear` so the `Hub` atomically replaces the previous `Native Session ID` on that socket with zero stale IDs left in `GET /sessions`.
- [x] Handles incoming `send` frames: attaches validated `.png`/`.jpg`/`.jpeg`/`.webp` (`<= 4 MiB`) files as base64 `ImageContent` alongside `TextContent` in `pi.sendUserMessage`; applies `"auto"` (`omit deliverAs` when `ctx.isIdle()` is `true` → `delivery: "prompt"`, `deliverAs: "followUp"` when `false`) and forwards explicit `"followUp"` / `"steer"` / `"aside"` verbatim, always with `attribution: "agent"`.
- [x] Registers `/live-push-id` via `pi.registerCommand("live-push-id", ...)` displaying the current `Native Session ID`, `Hub` connection state, and `127.0.0.1:<port>`.
- [x] Verified end-to-end via automated `bun test` through the `omp` Extension testing seam (real `Hub` + fake `ExtensionAPI` / `ExtensionContext` harness).
