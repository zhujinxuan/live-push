# 06: Windows installer (install.ps1) and dual-harness readiness verification

**What to build:** The one-command Windows setup script (`install.ps1`) that wires both plugins into the user environment, writes the `Runtime Manifest`, reinforces `token` ACLs without ever touching `~/.gemini/config/config.json`, and verifies readiness across both harnesses. See [spec.md](../spec.md) and [GLOSSARY.md](../../../GLOSSARY.md).

**Blocked by:** 03 — live-push CLI (ensure, status, stop, list, send); 04 — omp Harness Worker plugin and /live-push-id command; 05 — Antigravity Harness Worker, Session Announce hook, On-Demand Verification, and /live-push-id skill

**Status:** ready-for-agent

- [ ] Links the `omp` plugin via `omp plugin link`, installs/links the Antigravity plugin into `~/.gemini/config/plugins/live-push/` (overridable parameters for isolated testing), and never reads/modifies `~/.gemini/config/config.json`.
- [ ] Writes `%USERPROFILE%\.live-push\runtime.json` (`LIVE_PUSH_HOME`-aware) with absolute `bun_path` and `hub_entry` so GUI-launched Antigravity Sidecar/hooks locate `bun` without terminal `PATH`.
- [ ] Reinforces Windows user-private `icacls` permissions on `%USERPROFILE%\.live-push\token` if present, and prints the exact one-time manual instruction to set `sidecars["live-push/bridge"].enabled = true` in `~/.gemini/config/config.json`.
- [ ] Automated installer verification test runs `install.ps1` against isolated temporary target paths and confirms generated `runtime.json`, plugin wiring, and non-modification of any `config.json`.
- [ ] Includes and executes a live Windows dual-harness smoke check (or documents exact run output): `omp` idle + busy `followUp` wake with `.png`, `omp` subagent exclusion, Antigravity App wake with `.png` via `read_file` and `nestingDepth > 0` exclusion, and windowless detached `Hub` auto-start after `live-push stop`.
