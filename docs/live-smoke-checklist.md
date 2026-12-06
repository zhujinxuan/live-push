# `live-push` Windows Live Dual-Harness Smoke Checklist

Operator-only runbook for verifying `live-push` on Windows with **`omp` (`19.0.1+`)** and **Antigravity App**. Use throwaway conversations and a non-sensitive PNG with recognizable content.

> **Hard Policy Constraint:** `agy acp` is permanently excluded and must **never** be used. Do not automate edits to `~/.gemini/config/config.json`.

---

## 1. Install & Pre-Flight

From the repository root in PowerShell, with the harnesses closed:

```powershell
omp --version
agy plugin validate .\antigravity-plugin --strict
powershell -NoProfile -ExecutionPolicy Bypass -File .\scripts\install.ps1
omp plugin list
Get-Content -Raw -LiteralPath (Join-Path $HOME '.live-push\runtime.json')
Get-Item -Force -LiteralPath (Join-Path $HOME '.gemini\config\plugins\live-push') |
  Select-Object FullName, LinkType, Target

$png = (Resolve-Path -LiteralPath (Read-Host 'Path to the smoke-test PNG')).ProviderPath
```

Use the default install paths and Hub port for this checklist. Confirm validation and installation succeeded, `live-push-omp` is linked, `bun_path` and `hub_entry` are absolute, and the Antigravity plugin path is a junction or symbolic link to `antigravity-plugin`. If install refuses an existing unowned path (including a plain directory from an older copy install), review it and move it aside before retrying.

On Windows, the Hub restricts a new token with `icacls` before writing the secret. For an existing token, the Hub and installer replace only its access rules with one protected read/write grant for the current user. This also removes explicit grants to other accounts without requiring elevation. To inspect the result, run `icacls "$HOME\.live-push\token"`; do not print the token contents.

**One-time manual step:** In `~/.gemini/config/config.json`, the operator enables `sidecars["live-push/bridge"].enabled = true`. Start Antigravity App after making the change.

**CLI behavior:** `list`, `send`, and `ensure` may start an offline Hub. `status` only checks it, and `stop` shuts it down without starting it. For a session ID or message beginning with `-`, put all options before `--`, then pass the ID and message after it.

---

## 2. `omp` Harness Checks (Idle/Busy Wake + `.png` + Subagent Exclusion)

1. Open a new interactive `omp` TUI session. Run `/live-push-id` and copy the parent Native Session ID.
2. In the repository PowerShell terminal, enter that ID and confirm it appears in the list:
   ```powershell
   $ompId = Read-Host 'omp Native Session ID'
   bun .\hub\src\cli.ts list --harness omp --json
   ```
3. With `omp` idle at the prompt, run:
   ```powershell
   bun .\hub\src\cli.ts send $ompId 'Describe the attached smoke-test image.' --harness omp --image $png --json
   ```
   Expect exit `0` and `delivery: "prompt"`. In the TUI, verify a new turn starts and sees the inline PNG.
4. In the TUI, start a turn that takes long enough to send the next command (for example, ask it to run `Start-Sleep -Seconds 20`). While that turn is active, run:
   ```powershell
   bun .\hub\src\cli.ts send $ompId 'After this turn, describe the attached smoke-test image.' --harness omp --image $png --deliver auto --json
   ```
   Expect exit `0` and `delivery: "followUp"`. Verify the original turn is not interrupted and the queued turn sees the PNG after the original finishes.
5. List the sessions once more to record the baseline, then use `/task` in the TUI to start a child task. Run the same list command while the child is active:
   ```powershell
   bun .\hub\src\cli.ts list --harness omp --json
   ```
   The parent ID must remain listed, with no new entry for the child. A list taken only after the child exits does not prove exclusion.

---

## 3. Antigravity App Checks (Wake + `.png` via `read_file` + `nestingDepth > 0` Exclusion)

1. Open a new top-level Antigravity App conversation, run `/live-push-id`, and copy its Native Session ID (`conversationId`). Confirm the Hub is online. Run this in the repository terminal:
   ```powershell
   $agId = Read-Host 'Antigravity conversationId'
   bun .\hub\src\cli.ts list --harness antigravity --json
   ```
   Expect the parent ID to appear after its asynchronous Session Announce is verified.
2. With the conversation open, run:
   ```powershell
   bun .\hub\src\cli.ts send $agId 'Describe the attached smoke-test image.' --harness antigravity --image $png --json
   ```
   Expect exit `0` and `delivery: "agentapi"`. In the app, verify the prompt reached that conversation and the tool trace shows `read_file` opening the expected PNG path. A delivery receipt alone does not prove the image was read.
3. In the app, start a child conversation and have the child run `Write-Output $env:ANTIGRAVITY_CONVERSATION_ID` in PowerShell. Keep the child active while checking. Copy its ID, which must differ from the parent ID, and enter it in the repository terminal:
   ```powershell
   $childId = Read-Host 'Active Antigravity child conversationId'
   ```
   Verify the child ID is valid and reports `nestingDepth > 0`. Use the app's shell for the metadata lookup if `agentapi` is not on the repository terminal's PATH; enter the same child ID there:
   ```powershell
   $id = Read-Host 'Same active Antigravity child conversationId'
   if ($env:ANTIGRAVITY_AGENTAPI_EXE) {
     & $env:ANTIGRAVITY_AGENTAPI_EXE agentapi get-conversation-metadata $id
   } else {
     agentapi get-conversation-metadata $id
   }
   ```
   If you cannot verify a valid, active child ID, mark this check **not verified**; a `404` for an unknown ID does not prove subagent exclusion.
4. From the repository terminal, confirm the child is absent from discovery and cannot receive a wake:
   ```powershell
   bun .\hub\src\cli.ts list --harness antigravity --json
   bun .\hub\src\cli.ts send $childId 'Smoke test: this wake must be rejected.' --harness antigravity
   ```
   Expect the parent in the list, no child entry, and exit `1` with HTTP `404` (`session_not_found`) for the child.

---

## 4. Windowless Detached Hub Auto-Start After `live-push stop`

1. Note the current Hub PID, then close all `omp` smoke sessions and fully quit Antigravity App. Otherwise a worker can restart the Hub before you observe it offline.
   ```powershell
   bun .\hub\src\cli.ts status
   ```
2. Stop the Hub and confirm it is offline before testing auto-start:
   ```powershell
   bun .\hub\src\cli.ts stop
   bun .\hub\src\cli.ts status
   Test-Path -LiteralPath (Join-Path $HOME '.live-push\hub.json')
   ```
   Expect `stop` to exit `0`, `status` to report offline, and `Test-Path` to print `False`.
3. Start Antigravity App with the Sidecar enabled. Watch the desktop for a console flash as the GUI-launched worker starts the Hub; **do not run `list`, `send`, or `ensure` first**, as those can start the Hub from the CLI instead. After startup, check from PowerShell:
   ```powershell
   bun .\hub\src\cli.ts status --json
   ```
   Expect a new Hub PID on `127.0.0.1:17321` with no extra console window appearing. If you also want to check CLI auto-start, repeat steps 1–2, then run `bun .\hub\src\cli.ts ensure --json` from the existing terminal and observe whether a separate console window appears.

## Recording Proof

Record the harness versions, CLI output or error and exit code, and what you observed in the TUI or app. Do not record the Hub token or private conversation content. The automated suite does not establish live delivery, GUI `read_file` use, live subagent exclusion, or absence of a console flash. Mark any step you did not observe **not verified**.
