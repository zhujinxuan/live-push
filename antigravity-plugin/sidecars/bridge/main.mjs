import { execFile, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { MessageChannel } from "node:worker_threads";
import { DEFAULT_HUB_PORT, readConfiguredHubPort } from "../../hub-port.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_HUB_HOST = "127.0.0.1";

function nonEmpty(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function resolveLivePushHome() {
  return nonEmpty(process.env.LIVE_PUSH_HOME) ?? join(homedir(), ".live-push");
}

function readJsonSafe(filePath) {
  if (!existsSync(filePath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

function resolveRuntime(homeDir) {
  const manifest = readJsonSafe(join(homeDir, "runtime.json"));
  const bunPath =
    nonEmpty(process.env.LIVE_PUSH_BUN) ??
    nonEmpty(manifest?.bun_path) ??
    "bun";
  const hubEntry =
    nonEmpty(process.env.LIVE_PUSH_HUB_ENTRY) ??
    nonEmpty(manifest?.hub_entry) ??
    resolve(__dirname, "../../../hub/src/server.ts");
  return { bunPath, hubEntry };
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function probeHealthz(port, timeoutMs = 500) {
  try {
    const res = await fetch(`http://${DEFAULT_HUB_HOST}:${port}/healthz`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return null;
    const body = await res.json();
    if (body && body.ok === true && body.service === "live-push-hub") {
      return body;
    }
    return null;
  } catch {
    return null;
  }
}

async function ensureHub(homeDir, port) {
  const existing = await probeHealthz(port, 500);
  if (existing) {
    return existing;
  }

  const { bunPath, hubEntry } = resolveRuntime(homeDir);
  let spawnError = null;
  const child = spawn(bunPath, [hubEntry], {
    detached: true,
    windowsHide: true,
    stdio: "ignore",
    env: {
      ...process.env,
      LIVE_PUSH_HOME: homeDir,
      LIVE_PUSH_PORT: String(port),
    },
  });
  child.on("error", (err) => {
    spawnError = err;
  });
  child.unref();

  const deadline = Date.now() + 3000;
  while (Date.now() < deadline) {
    if (spawnError) {
      throw new Error(`Failed to spawn live-push-hub: ${spawnError.message}`);
    }
    const health = await probeHealthz(port, 500);
    if (health) {
      return health;
    }
    await sleep(50);
  }
  throw new Error(`Timed out waiting for live-push-hub on ${DEFAULT_HUB_HOST}:${port}`);
}

function readToken(homeDir) {
  const tokenPath = join(homeDir, "token");
  return readFileSync(tokenPath, "utf8").trim();
}

function execAgentApi(subArgs, timeoutMs = 15_000) {
  const exe = nonEmpty(process.env.ANTIGRAVITY_AGENTAPI_EXE);
  const file = exe || "agentapi";
  const args = [...(exe ? ["agentapi"] : []), ...subArgs];
  return new Promise((resolvePromise) => {
    execFile(
      file,
      args,
      { encoding: "utf8", timeout: timeoutMs, windowsHide: true, maxBuffer: 4 * 1024 * 1024 },
      (err, stdout, stderr) => {
        resolvePromise({ err, stdout: stdout ?? "", stderr: stderr ?? "" });
      },
    );
  });
}

function parseJsonSafe(text) {
  if (!text || typeof text !== "string") return null;
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

function extractWorkspacePaths(meta) {
  const out = [];
  const seen = new Set();
  const add = (val) => {
    if (typeof val === "string" && val.trim().length > 0 && !seen.has(val)) {
      seen.add(val);
      out.push(val);
    }
  };
  if (Array.isArray(meta.workspaces)) {
    for (const w of meta.workspaces) {
      add(w?.workspaceFolderAbsoluteUri);
    }
  }
  if (Array.isArray(meta.workspaceUris)) {
    for (const u of meta.workspaceUris) {
      add(u);
    }
  }
  if (Array.isArray(meta.workspace_paths)) {
    for (const p of meta.workspace_paths) {
      add(p);
    }
  }
  return out;
}

async function queryConversationMetadata(sessionId) {
  const { err, stdout, stderr } = await execAgentApi(["get-conversation-metadata", sessionId], 10_000);
  const parsed = parseJsonSafe(stdout);
  if (parsed?.error) {
    return {
      ok: false,
      is_top_level: false,
      workspace_paths: [],
      error: String(parsed.error),
    };
  }
  if (err) {
    return {
      ok: false,
      is_top_level: false,
      workspace_paths: [],
      error: stderr.trim() || err.message || "metadata_failed",
    };
  }

  const convMeta = parsed?.response?.conversationMetadata ?? parsed?.conversationMetadata;
  const meta = convMeta?.metadata ?? parsed?.metadata;
  if (!meta || typeof meta !== "object") {
    return {
      ok: false,
      is_top_level: false,
      workspace_paths: [],
      error: "not_found: missing conversationMetadata",
    };
  }

  const isTopLevel = meta.parentConversationId === "" && meta.nestingDepth === 0;
  const workspacePaths = extractWorkspacePaths(meta);
  const projectId =
    typeof meta.projectId === "string"
      ? meta.projectId
      : (typeof meta.project_id === "string" ? meta.project_id : "");

  return {
    ok: true,
    is_top_level: isTopLevel,
    workspace_paths: workspacePaths,
    ...(projectId ? { project_id: projectId } : {}),
  };
}

function formatWakePrompt(message, images) {
  let content = String(message ?? "");
  if (Array.isArray(images) && images.length > 0) {
    const lines = images.map((p) => `- ${p}`).join("\n");
    content += `\n\nAttached image files (inspect via read_file):\n${lines}`;
  }
  return content;
}

async function deliverViaAgentApi(msg) {
  const content = formatWakePrompt(msg.message, msg.images);
  const subArgs = ["send-message"];
  if (typeof msg.title === "string" && msg.title.trim().length > 0) {
    subArgs.push(`--title=${msg.title}`);
  }
  subArgs.push("--", msg.session_id, content);

  const { err, stdout, stderr } = await execAgentApi(subArgs, 30_000);
  const parsed = parseJsonSafe(stdout);
  if (parsed?.error) {
    return { ok: false, error: String(parsed.error) };
  }
  if (err) {
    return { ok: false, error: stderr.trim() || err.message || "agentapi send-message failed" };
  }
  return { ok: true };
}

function sendJson(ws, payload) {
  if (ws && ws.readyState === WebSocket.OPEN) {
    ws.send(JSON.stringify(payload));
  }
}

async function startSidecar() {
  const port = readConfiguredHubPort() ?? DEFAULT_HUB_PORT;
  const homeDir = resolveLivePushHome();
  const minBackoffMs = Number.parseInt(process.env.LIVE_PUSH_RECONNECT_MIN_MS ?? "", 10) || 500;
  const maxBackoffMs = Number.parseInt(process.env.LIVE_PUSH_RECONNECT_MAX_MS ?? "", 10) || 5000;

  let backoffMs = minBackoffMs;
  let currentWs = null;
  let reconnectTimer = null;
  let stopped = false;
  let preemptionHold = null;
  const sendQueues = new Map();

  function enqueueSend(sessionId, task) {
    const prev = sendQueues.get(sessionId) ?? Promise.resolve();
    const next = prev.then(task, task);
    const tracked = next.catch(() => {});
    sendQueues.set(sessionId, tracked);
    tracked.finally(() => {
      if (sendQueues.get(sessionId) === tracked) {
        sendQueues.delete(sessionId);
      }
    });
  }

  function scheduleReconnect() {
    if (stopped || reconnectTimer) return;
    const delay = backoffMs;
    backoffMs = Math.min(maxBackoffMs, backoffMs * 2);
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      void connectOnce();
    }, delay);
  }

  async function connectOnce() {
    if (stopped) return;
    try {
      await ensureHub(homeDir, port);
      const token = readToken(homeDir);
      if (stopped) return;

      const ws = new WebSocket(`ws://${DEFAULT_HUB_HOST}:${port}/register`);
      currentWs = ws;
      let opened = false;

      ws.addEventListener("open", () => {
        opened = true;
        sendJson(ws, { type: "auth", token });
        sendJson(ws, { type: "register", role: "antigravity-worker", pid: process.pid });
      });

      ws.addEventListener("message", (ev) => {
        const msg = parseJsonSafe(typeof ev.data === "string" ? ev.data : String(ev.data));
        if (!msg || typeof msg !== "object") return;

        if (msg.type === "metadata" && typeof msg.request_id === "string" && typeof msg.session_id === "string") {
          void (async () => {
            try {
              const result = await queryConversationMetadata(msg.session_id);
              sendJson(ws, {
                type: "metadata_result",
                request_id: msg.request_id,
                ...result,
              });
            } catch (err) {
              sendJson(ws, {
                type: "metadata_result",
                request_id: msg.request_id,
                ok: false,
                is_top_level: false,
                workspace_paths: [],
                error: err instanceof Error ? err.message : String(err),
              });
            }
          })();
          return;
        }

        if (msg.type === "send" && typeof msg.request_id === "string" && typeof msg.session_id === "string") {
          enqueueSend(msg.session_id, async () => {
            try {
              const res = await deliverViaAgentApi(msg);
              if (res.ok) {
                sendJson(ws, {
                  type: "ack",
                  request_id: msg.request_id,
                  ok: true,
                  delivery: "agentapi",
                });
              } else {
                sendJson(ws, {
                  type: "ack",
                  request_id: msg.request_id,
                  ok: false,
                  delivery: "agentapi",
                  error: res.error,
                });
              }
            } catch (err) {
              sendJson(ws, {
                type: "ack",
                request_id: msg.request_id,
                ok: false,
                delivery: "agentapi",
                error: err instanceof Error ? err.message : String(err),
              });
            }
          });
        }
      });

      ws.addEventListener("close", ({ code }) => {
        if (currentWs !== ws) return;
        currentWs = null;
        if (code === 4000) {
          // The supervisor restarts exited processes; stay dormant after yielding to a replacement.
          stopped = true;
          preemptionHold = new MessageChannel();
          preemptionHold.port1.ref();
          return;
        }
        // Open only confirms the upgrade. A rejected first-frame auth must not reset backoff.
        if (opened && code !== 4001) backoffMs = minBackoffMs;
        scheduleReconnect();
      });
    } catch {
      scheduleReconnect();
    }
  }

  const shutdown = () => {
    stopped = true;
    if (reconnectTimer) {
      clearTimeout(reconnectTimer);
      reconnectTimer = null;
    }
    preemptionHold?.port1.close();
    preemptionHold?.port2.close();
    if (currentWs) {
      try {
        currentWs.close(1000, "sidecar_shutdown");
      } catch {
        // ignore
      }
    }
    process.exit(0);
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);

  await connectOnce();
}

void startSidecar().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
