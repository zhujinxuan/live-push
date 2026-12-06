# 06: Windows installer (install.ps1) and dual-harness readiness verification

**What to build:** The one-command Windows setup script (`install.ps1`) that wires both plugins into the user environment, writes the `Runtime Manifest`, reinforces `token` ACLs without ever touching `~/.gemini/config/config.json`, and verifies readiness across both harnesses. See [spec.md](../spec.md) and [GLOSSARY.md](../../../GLOSSARY.md).

**Blocked by:** 03 — live-push CLI (ensure, status, stop, list, send); 04 — omp Harness Worker plugin and /live-push-id command; 05 — Antigravity Harness Worker, Session Announce hook, On-Demand Verification, and /live-push-id skill

**Status:** resolved

- [x] Links the `omp` plugin via `omp plugin link`, installs/links the Antigravity plugin into `~/.gemini/config/plugins/live-push/` (overridable parameters for isolated testing), and never reads/modifies `~/.gemini/config/config.json`.
- [x] Writes `%USERPROFILE%\.live-push\runtime.json` (`LIVE_PUSH_HOME`-aware) with absolute `bun_path` and `hub_entry` so GUI-launched Antigravity Sidecar/hooks locate `bun` without terminal `PATH`.
- [x] Reinforces the Windows token ACL if the token exists, replacing inherited and explicit grants with a single current-user read/write grant. Uses an access-only DACL write: `icacls /restore` required privileges unavailable to the ordinary test user. Prints the one-time manual Sidecar enablement instruction.
- [x] Automated installer verification runs against isolated temporary targets and confirms `runtime.json`, plugin wiring, and absence of a generated `config.json`. No real user settings are read or changed.
- [x] **Live Windows smoke handoff:** [the operator checklist](../../../docs/live-smoke-checklist.md) is ready for human execution. **Not run:** real `omp` idle/busy wakes and subagent exclusion, Antigravity `.png` inspection and subagent exclusion, and windowless detached restart. The operator enables the Sidecar manually and records observed results; the installer does not edit `config.json`.
