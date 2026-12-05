# 03: live-push CLI (ensure, status, stop, list, send)

**What to build:** The `live-push` command-line tool so users and local scripts can ensure the `Hub` is running, inspect live sessions, send a `Wake Request` with optional images and `Delivery Mode`, and stop the `Hub` safely from PowerShell. See [spec.md](../spec.md) and [GLOSSARY.md](../../../GLOSSARY.md).

**Blocked by:** 02 — Core Hub loopback service and detached auto-start (ensure-hub)

**Status:** ready-for-agent

- [ ] `live-push ensure` starts or reuses the `Hub` via the shared `ensure-hub` helper and outputs status summary/JSON.
- [ ] `live-push status` reads `hub.json`/token under `LIVE_PUSH_HOME` (default `%USERPROFILE%\.live-push\`), queries `GET /healthz` and `GET /sessions`, and reports connection/session counts clearly (exiting non-zero with a clear message when offline).
- [ ] `live-push stop` calls authenticated `POST /internal/shutdown` first; on timeout or failure, verifies `/healthz` reports matching `pid` and `"service": "live-push-hub"` before terminating the PID and cleaning up `hub.json`.
- [ ] `live-push list [--workspace <path>] [--harness omp|antigravity] [--json]` queries `GET /sessions` and prints either a readable table or JSON.
- [ ] `live-push send <session_id> <message> [--harness omp|antigravity] [--image <path>]... [--title <title>] [--deliver auto|followUp|steer|aside] [--timeout <ms>]` submits a `Wake Request` to `POST /send`, prints delivery result, and surfaces `400`/`401`/`404`/`409`/`502`/`504` errors with non-zero exit codes.
- [ ] Verified end-to-end via automated `bun test` CLI invocations against a real `Hub` (isolated `LIVE_PUSH_HOME` and ephemeral port).
