import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

const DEFAULT_HUB_HOST = "127.0.0.1";
const DEFAULT_HUB_PORT = 17321;
const THROTTLE_MS = 60_000;
const HTTP_TIMEOUT_MS = 90;
const MAX_CACHE_ENTRIES = 64;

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
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function resolvePort(hubState) {
  const rawEnv = nonEmpty(process.env.LIVE_PUSH_PORT);
  if (rawEnv !== undefined) {
    const parsed = Number.parseInt(rawEnv, 10);
    if (!Number.isNaN(parsed) && parsed >= 1 && parsed <= 65535) {
      return parsed;
    }
  }
  if (typeof hubState?.port === "number" && hubState.port >= 1 && hubState.port <= 65535) {
    return hubState.port;
  }
  return DEFAULT_HUB_PORT;
}

async function readStdinText() {
  const chunks = [];
  for await (const chunk of process.stdin) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
  }
  return Buffer.concat(chunks).toString("utf8").trim();
}

function updateAnnounceCache(cachePath, homeDir, conversationId, hubPid, nowMs) {
  const existing = readJsonSafe(cachePath) ?? {};
  const next = {};
  const entries = Object.entries(existing)
    .filter(([id, val]) => {
      if (id === conversationId) return false;
      return (
        val &&
        typeof val === "object" &&
        typeof val.announced_at === "number" &&
        nowMs - val.announced_at < THROTTLE_MS
      );
    })
    .slice(-(MAX_CACHE_ENTRIES - 1));

  for (const [id, val] of entries) {
    next[id] = val;
  }
  next[conversationId] = { hub_pid: hubPid, announced_at: nowMs };

  mkdirSync(homeDir, { recursive: true });
  const tmpPath = `${cachePath}.${process.pid}.tmp`;
  writeFileSync(tmpPath, JSON.stringify(next), "utf8");
  renameSync(tmpPath, cachePath);
}

async function main() {
  try {
    const rawStdin = await readStdinText();
    if (!rawStdin) return;

    const input = JSON.parse(rawStdin);
    if (!input || typeof input !== "object") return;

    const conversationId = nonEmpty(input.conversationId);
    if (!conversationId) return;

    const homeDir = resolveLivePushHome();
    const tokenPath = join(homeDir, "token");
    if (!existsSync(tokenPath)) return;

    const token = readFileSync(tokenPath, "utf8").trim();
    if (!token) return;

    const hubState = readJsonSafe(join(homeDir, "hub.json"));
    const hubPid = typeof hubState?.pid === "number" && hubState.pid > 0 ? hubState.pid : 0;
    const port = resolvePort(hubState);

    const hookEventName = typeof input.hookEventName === "string" ? input.hookEventName : "";
    const cachePath = join(homeDir, "announce-cache.json");

    if (hookEventName === "PreInvocation" && hubPid > 0) {
      const cache = readJsonSafe(cachePath);
      const cached = cache?.[conversationId];
      if (
        cached &&
        typeof cached === "object" &&
        cached.hub_pid === hubPid &&
        typeof cached.announced_at === "number" &&
        Date.now() - cached.announced_at < THROTTLE_MS
      ) {
        return;
      }
    }

    const workspacePaths = Array.isArray(input.workspacePaths)
      ? input.workspacePaths.filter((p) => typeof p === "string" && p.length > 0)
      : [];
    const cwd = typeof input.cwd === "string" ? input.cwd : "";

    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), HTTP_TIMEOUT_MS);
    try {
      const res = await fetch(`http://${DEFAULT_HUB_HOST}:${port}/internal/announce`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          session_id: conversationId,
          workspace_paths: workspacePaths,
          cwd,
        }),
        signal: ac.signal,
      });

      if (res.ok && hubPid > 0) {
        updateAnnounceCache(cachePath, homeDir, conversationId, hubPid, Date.now());
      }
    } finally {
      clearTimeout(timer);
    }
  } catch {
    // Swallow all errors so Antigravity turns are never blocked or failed.
  } finally {
    process.stdout.write("{}\n");
    process.exitCode = 0;
  }
}

void main();
