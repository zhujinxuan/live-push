# `live-push` Windows Live Dual-Harness Smoke Checklist

Concise operator runbook for verifying `live-push` end-to-end on Windows against real **`omp` (`19.0.1+`)** and **Antigravity App** conversations.

> **Hard Policy Constraint:** `agy acp` is permanently excluded and must **never** be used. Do not automate edits to `~/.gemini/config/config.json`.

---

## 1. Install & Pre-Flight

From the repository root in PowerShell:

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
agy plugin validate .\antigravity-plugin
```

Confirm:
- `%USERPROFILE%\.live-push\runtime.json` exists with absolute `bun_path` and `hub_entry`.
- `omp plugin list` shows `live-push-omp` linked.
- `~/.gemini/config/plugins/live-push` links/points to `antigravity-plugin\`.
- **One-time manual step:** in `~/.gemini/config/config.json`, ensure `sidecars["live-push/bridge"].enabled = true`, then restart Antigravity App if you changed `config.json`.

---

## 2. `omp` Harness Checks (Idle/Busy Wake + `.png` + Subagent Exclusion)

1. Open an interactive `omp` TUI session in a workspace and run `/live-push-id` to copy its `Native Session ID` (`sessionId`).
2. Verify discovery from another terminal:
   ```powershell
   bun ./hub/src/cli.ts list --harness omp
   ```
3. **Idle wake with `.png`:** With `omp` idle at the prompt, send a Wake Request:
   ```powershell
   bun ./hub/src/cli.ts send <omp_session_id> "Describe the attached image." --harness omp --image C:\abs\path\sample.png
   ```
   - Expected: CLI exits `0` with `delivery: "prompt"`; `omp` starts a turn immediately and inspects the inline `.png`.
4. **Busy wake (`followUp`):** Start a long-running turn in `omp` (e.g. a multi-step command), and while `omp` is busy run:
   ```powershell
   bun ./hub/src/cli.ts send <omp_session_id> "Report after current turn finishes." --harness omp --image C:\abs\path\sample.png --deliver auto
   ```
   - Expected: CLI returns `delivery: "followUp"`; the active turn is **not** interrupted and the message runs right after the turn completes.
5. **Subagent exclusion:** Trigger an `omp` subagent (`/task ...`).
   - Expected: Only the parent `Top-Level Session` appears in `bun ./hub/src/cli.ts list --harness omp`; no child task `sessionId` registers in the Hub.

---

## 3. Antigravity App Checks (Wake + `.png` via `read_file` + `nestingDepth > 0` Exclusion)

1. Open a top-level Antigravity App conversation and run `/live-push-id` to confirm `conversationId` and Hub connectivity.
2. Verify discovery:
   ```powershell
   bun ./hub/src/cli.ts list --harness antigravity
   ```
3. **Wake with `.png` via `read_file`:**
   ```powershell
   bun ./hub/src/cli.ts send <conversation_id> "Inspect the screenshot and summarize what you see." --harness antigravity --image C:\abs\path\sample.png
   ```
   - Expected: CLI exits `0` with `delivery: "agentapi"`; the open Antigravity conversation receives the prompt and inspects `C:\abs\path\sample.png` using `read_file`.
4. **Subagent exclusion (`nestingDepth > 0`):** Spawn a subagent inside Antigravity App and capture its child `conversationId`.
   - Expected: The child conversation never appears in `bun ./hub/src/cli.ts list --harness antigravity`, and `bun ./hub/src/cli.ts send <child_conversation_id> "test" --harness antigravity` fails with `404` (`session_not_found`).

---

## 4. Windowless Detached Hub Auto-Start After `live-push stop`

1. Stop the running Hub:
   ```powershell
   bun ./hub/src/cli.ts stop
   bun ./hub/src/cli.ts status
   ```
   - Expected: `stop` exits `0`, `%USERPROFILE%\.live-push\hub.json` is removed, and `status` reports Hub offline.
2. Trigger lazy auto-start (either run `bun ./hub/src/cli.ts ensure`, send a prompt in Antigravity App so `PreInvocation` / Sidecar runs, or wait for `omp` reconnect):
   ```powershell
   bun ./hub/src/cli.ts ensure --json
   bun ./hub/src/cli.ts status
   ```
   - Expected:
     - Hub spawns detached in the background **without any visible console window flash** (`windowsHide: true`, resolved via `runtime.json`).
     - `status` reports Hub online with a new `pid` on `127.0.0.1:17321`.
     - Existing `omp` sessions reconnect automatically and Antigravity sessions remain addressable (via `Session Announce` or `On-Demand Verification`).
