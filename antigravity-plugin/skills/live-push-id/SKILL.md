---
name: live-push-id
description: >-
  Surface the current Antigravity conversationId (Native Session ID) and
  live-push Hub connection status so external tools can route Wake Requests
  to this conversation. Use when the user invokes /live-push-id or asks for
  their live-push session ID or Hub status.
---

# Live Push Session ID (`/live-push-id`)

Report the current Antigravity **Native Session ID** (`conversationId`) and **Hub** status cleanly without exposing the Bearer token stored in `~/.live-push/token`.

## Steps

1. Run a single PowerShell / shell command to read the current `ANTIGRAVITY_CONVERSATION_ID` environment variable and probe the local Hub (`/healthz` and authenticated `/sessions` count if `token` exists, never printing the token itself):

   ```powershell
   $cid = $env:ANTIGRAVITY_CONVERSATION_ID
   $homeDir = if ($env:LIVE_PUSH_HOME) { $env:LIVE_PUSH_HOME } else { Join-Path $HOME ".live-push" }
   $port = if ($env:LIVE_PUSH_PORT) { $env:LIVE_PUSH_PORT } else { "17321" }
   $health = $null
   try {
     $health = Invoke-RestMethod -Uri "http://127.0.0.1:$port/healthz" -TimeoutSec 1
   } catch {}
   $registered = $false
   $tokenPath = Join-Path $homeDir "token"
   if ($health -and $cid -and (Test-Path $tokenPath)) {
     try {
       $tok = (Get-Content -Raw $tokenPath).Trim()
       $sess = Invoke-RestMethod -Uri "http://127.0.0.1:$port/sessions?harness=antigravity" -Headers @{ Authorization = "Bearer $tok" } -TimeoutSec 1
       $registered = [bool]($sess.sessions | Where-Object { $_.session_id -eq $cid })
     } catch {}
   }
   [pscustomobject]@{
     harness = "antigravity"
     session_id = $cid
     hub_online = [bool]($health -and $health.ok)
     hub_url = "http://127.0.0.1:$port"
     hub_pid = $health.pid
     registered_in_hub = $registered
   } | ConvertTo-Json
   ```

2. Present to the user:
   - **Native Session ID (`conversationId`)**: the `session_id` value (easy to copy).
   - **Hub Status**: online/offline (`http://127.0.0.1:<port>`, `pid` if online) and whether this conversation is currently cached in `/sessions` (note that even if not yet cached, `POST /send` with this `session_id` performs On-Demand Verification while the Sidecar is connected).
   - If the Sidecar is offline, remind the user to verify `sidecars["live-push/bridge"].enabled = true` in `~/.gemini/config/config.json` (never edit `config.json` automatically).
