# live-push

`live-push` is a local session-wake bridge that allows local tools to route a prompt and optional image references into an already-open interactive agent conversation in a supported harness without using `agy acp`.

## Language

**Hub**:
The single local loopback HTTP and WebSocket service (`127.0.0.1`) that tracks live top-level sessions and routes wake requests to connected harness adapters.
_Avoid_: Daemon, broker, relay

**Harness**:
An interactive AI coding runtime supported by `live-push`, specifically `omp` or Antigravity App.
_Avoid_: Client, agent app, backend

**Native Session ID**:
The harness-assigned identifier for an existing conversation (`sessionId` in `omp`, `conversationId` in Antigravity App).
_Avoid_: Synthetic session ID, thread ID, chat ID

**Top-Level Session**:
A user-owned root interactive conversation with no parent session (`nestingDepth === 0`), excluding all subagents and child tasks.
_Avoid_: Main thread, root agent

**Harness Worker**:
An outbound WebSocket client connected to the Hub—either an `omp` extension representing one `omp` session or the Antigravity Sidecar representing the desktop app.
_Avoid_: Agent listener, bridge server

**Wake Request**:
An authenticated `POST /send` request carrying a target `Native Session ID`, message text, optional local image paths, and delivery semantics.
_Avoid_: Push job, prompt injection

**Delivery Mode**:
The `deliver_as` hint controlling how an incoming `Wake Request` enters an interactive session (`auto`, `followUp`, `steer`, or `aside`).
_Avoid_: Queue mode, injection policy

**Session Announce**:
A best-effort notification sent by an Antigravity lifecycle hook to register a conversation's `Native Session ID` and workspace metadata with the Hub.
_Avoid_: Heartbeat, check-in

**On-Demand Verification**:
The Hub's fallback lookup through the Antigravity `Harness Worker` to validate a `Native Session ID` at send time when it is not yet cached in memory.
_Avoid_: Lazy sync, cold discovery

**Runtime Manifest**:
The user-local `runtime.json` file written during installation so GUI-launched processes can locate the Hub entrypoint and runtime executable without relying on shell `PATH`.
_Avoid_: Boot config, environment file
