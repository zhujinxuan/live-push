#!/usr/bin/env bun
import { existsSync, readFileSync, rmSync } from "node:fs";
import path from "node:path";
import { readToken } from "./auth";
import { ensureHub, probeHealthz } from "./ensure-hub";
import {
  DEFAULT_HUB_HOST,
  getHubStatePath,
  resolveHubPort,
  resolveLivePushHome,
} from "./paths";
import type { HealthzResponse, HubStateFile, SessionSummary } from "./types";

interface CliContext {
  homeDir: string;
  port: number;
  host: string;
  baseUrl: string;
  token: string | null;
  hubState: HubStateFile | null;
}

function readHubState(homeDir: string): HubStateFile | null {
  const statePath = getHubStatePath(homeDir);
  if (!existsSync(statePath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(statePath, "utf8")) as Partial<HubStateFile>;
    if (parsed && typeof parsed.pid === "number" && typeof parsed.port === "number") {
      return parsed as HubStateFile;
    }
    return null;
  } catch {
    return null;
  }
}

function resolveCliContext(): CliContext {
  const portOverride = process.env.LIVE_PUSH_PORT?.trim() ? resolveHubPort() : undefined;
  const homeDir = resolveLivePushHome();
  const hubState = readHubState(homeDir);
  const port = portOverride ?? resolveHubPort(hubState?.port);
  const host = DEFAULT_HUB_HOST;
  const baseUrl = `http://${host}:${port}`;
  const token = readToken(homeDir);
  return { homeDir, port, host, baseUrl, token, hubState };
}

async function ensureCliContext(): Promise<CliContext> {
  const ctx = resolveCliContext();
  const { started } = await ensureHub({ homeDir: ctx.homeDir, port: ctx.port });
  if (started || !ctx.token) ctx.token = readToken(ctx.homeDir);
  return ctx;
}

function printUsage(): void {
  console.log(`Usage: live-push <command> [options]

Commands:
  ensure [--json]
  status [--json]
  stop [--timeout <ms>] [--json]
  list [--workspace <path>] [--harness omp|antigravity] [--json]
  send <session_id> <message> [--harness omp|antigravity] [--image <path>]... [--title <title>] [--deliver auto|followUp|steer|aside] [--timeout <ms>] [--json]
  To send literal arguments beginning with '-', put options first, then -- <session_id> <message>.`);
}

async function cmdEnsure(args: string[]): Promise<number> {
  let jsonOutput = false;
  for (const arg of args) {
    if (arg === "--json") {
      jsonOutput = true;
    } else if (arg === "--help" || arg === "-h") {
      printUsage();
      return 0;
    } else {
      console.error(`Unknown option for ensure: ${arg}`);
      return 1;
    }
  }

  const result = await ensureHub();
  if (jsonOutput) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    const mode = result.started ? "started" : "reused";
    console.log(
      `live-push Hub running on ${DEFAULT_HUB_HOST}:${result.health.port} (pid=${result.health.pid}, version=${result.health.version}, ${mode})`,
    );
  }
  return 0;
}

async function fetchHubJson<T>(
  ctx: CliContext,
  route: string,
  init: RequestInit = {},
  timeoutMs = 3000,
): Promise<{ ok: true; status: number; data: T } | { ok: false; status: number; error: string; detail?: string }> {
  const headers = new Headers(init.headers);
  if (ctx.token) {
    headers.set("Authorization", `Bearer ${ctx.token}`);
  }
  let res: Response;
  try {
    res = await fetch(`${ctx.baseUrl}${route}`, {
      ...init,
      headers,
      signal: init.signal ?? AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return { ok: false, status: 0, error: "offline", detail: msg };
  }

  let body: Record<string, unknown> | null = null;
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    body = null;
  }

  if (!res.ok) {
    const error = typeof body?.error === "string" ? body.error : `http_${res.status}`;
    const detail = typeof body?.detail === "string" ? body.detail : undefined;
    return { ok: false, status: res.status, error, detail };
  }

  return { ok: true, status: res.status, data: (body ?? {}) as T };
}

function formatHttpFailure(
  ctx: CliContext,
  failure: { status: number; error: string; detail?: string },
): string {
  if (failure.status === 0) {
    return `live-push Hub is offline at ${ctx.baseUrl}${failure.detail ? ` (${failure.detail})` : ""}`;
  }
  return `Hub returned HTTP ${failure.status}: ${failure.error}${failure.detail ? ` - ${failure.detail}` : ""}`;
}

async function cmdStatus(args: string[]): Promise<number> {
  let jsonOutput = false;
  for (const arg of args) {
    if (arg === "--json") {
      jsonOutput = true;
    } else if (arg === "--help" || arg === "-h") {
      printUsage();
      return 0;
    } else {
      console.error(`Unknown option for status: ${arg}`);
      return 1;
    }
  }

  const ctx = resolveCliContext();
  const health = await probeHealthz(ctx.port, ctx.host, 1000);
  if (!health) {
    const staleNote = ctx.hubState
      ? ` (stale hub.json found for pid=${ctx.hubState.pid})`
      : "";
    console.error(`live-push Hub is offline at ${ctx.baseUrl}${staleNote}`);
    return 1;
  }

  const sessionsRes = await fetchHubJson<{ sessions: SessionSummary[] }>(ctx, "/sessions");
  if (!sessionsRes.ok) {
    console.error(formatHttpFailure(ctx, sessionsRes));
    return 1;
  }

  const sessions = Array.isArray(sessionsRes.data.sessions) ? sessionsRes.data.sessions : [];
  const ompCount = sessions.filter((s) => s.harness === "omp").length;
  const antigravityCount = sessions.filter((s) => s.harness === "antigravity").length;

  if (jsonOutput) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          health,
          hub_state: ctx.hubState,
          sessions_count: sessions.length,
          counts: {
            omp: ompCount,
            antigravity: antigravityCount,
          },
          sessions,
        },
        null,
        2,
      ),
    );
    return 0;
  }

  console.log(`live-push Hub: online at ${ctx.baseUrl}`);
  console.log(`  pid:         ${health.pid}`);
  console.log(`  version:     ${health.version}`);
  if (ctx.hubState?.started_at) {
    console.log(`  started_at:  ${ctx.hubState.started_at}`);
  }
  console.log(`  sessions:    ${sessions.length} total (omp=${ompCount}, antigravity=${antigravityCount})`);
  return 0;
}

function takeFlagValue(args: string[], index: number, flagName: string): { value: string; nextIndex: number } {
  const next = args[index + 1];
  if (next === undefined) {
    throw new Error(`Missing value for ${flagName}`);
  }
  return { value: next, nextIndex: index + 1 };
}

function parsePositiveIntFlag(value: string, flagName: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new Error(`Invalid ${flagName} value '${value}': expected a positive integer (ms)`);
  }
  return parsed;
}

function formatSessionsTable(sessions: SessionSummary[]): string {
  if (sessions.length === 0) {
    return "No active sessions.";
  }

  const headers = ["HARNESS", "SESSION_ID", "WORKSPACE", "TITLE", "PID", "LAST_ACTIVE"];
  const rows = sessions.map((s) => [
    s.harness,
    s.session_id,
    s.cwd || s.workspace_paths[0] || "-",
    s.title ?? "-",
    s.pid !== undefined ? String(s.pid) : "-",
    s.last_active_at,
  ]);

  const widths = headers.map((h, col) =>
    Math.max(h.length, ...rows.map((r) => r[col].length)),
  );

  const formatRow = (cols: string[]) =>
    cols.map((c, idx) => c.padEnd(widths[idx])).join("  ").trimEnd();

  return [
    formatRow(headers),
    formatRow(widths.map((w) => "-".repeat(w))),
    ...rows.map(formatRow),
  ].join("\n");
}

async function cmdList(args: string[]): Promise<number> {
  let workspace: string | undefined;
  let harness: string | undefined;
  let jsonOutput = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json") {
      jsonOutput = true;
    } else if (arg === "--workspace") {
      const taken = takeFlagValue(args, i, "--workspace");
      workspace = taken.value;
      i = taken.nextIndex;
    } else if (arg === "--harness") {
      const taken = takeFlagValue(args, i, "--harness");
      harness = taken.value;
      i = taken.nextIndex;
    } else if (arg === "--help" || arg === "-h") {
      printUsage();
      return 0;
    } else {
      console.error(`Unknown option for list: ${arg}`);
      return 1;
    }
  }

  if (harness !== undefined && harness !== "omp" && harness !== "antigravity") {
    console.error(`Invalid --harness value '${harness}': expected 'omp' or 'antigravity'`);
    return 1;
  }

  const params = new URLSearchParams();
  if (workspace !== undefined) {
    params.set("workspace", workspace);
  }
  if (harness !== undefined) {
    params.set("harness", harness);
  }

  const query = params.toString();
  const route = query ? `/sessions?${query}` : "/sessions";

  const ctx = await ensureCliContext();
  const res = await fetchHubJson<{ sessions: SessionSummary[] }>(ctx, route);
  if (!res.ok) {
    console.error(formatHttpFailure(ctx, res));
    return 1;
  }

  if (jsonOutput) {
    console.log(JSON.stringify(res.data, null, 2));
  } else {
    const sessions = Array.isArray(res.data.sessions) ? res.data.sessions : [];
    console.log(formatSessionsTable(sessions));
  }
  return 0;
}

interface SendApiResponse {
  ok: true;
  request_id: string;
  harness: string;
  session_id: string;
  delivery: string;
}

async function cmdSend(args: string[]): Promise<number> {
  const positionals: string[] = [];
  let harness: string | undefined;
  const images: string[] = [];
  let title: string | undefined;
  let deliverAs: string | undefined;
  let timeoutMs: number | undefined;
  let jsonOutput = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--") {
      positionals.push(...args.slice(i + 1));
      break;
    }
    if (arg === "--json") {
      jsonOutput = true;
    } else if (arg === "--help" || arg === "-h") {
      printUsage();
      return 0;
    } else if (arg === "--harness") {
      const taken = takeFlagValue(args, i, "--harness");
      harness = taken.value;
      i = taken.nextIndex;
    } else if (arg === "--image") {
      const taken = takeFlagValue(args, i, "--image");
      images.push(path.resolve(taken.value));
      i = taken.nextIndex;
    } else if (arg === "--title") {
      const taken = takeFlagValue(args, i, "--title");
      title = taken.value;
      i = taken.nextIndex;
    } else if (arg === "--deliver") {
      const taken = takeFlagValue(args, i, "--deliver");
      deliverAs = taken.value;
      i = taken.nextIndex;
    } else if (arg === "--timeout") {
      const taken = takeFlagValue(args, i, "--timeout");
      timeoutMs = parsePositiveIntFlag(taken.value, "--timeout");
      i = taken.nextIndex;
    } else if (arg.startsWith("-")) {
      console.error(`Unknown option for send: ${arg}`);
      return 1;
    } else {
      positionals.push(arg);
    }
  }

  if (positionals.length < 2) {
    console.error("Usage: live-push send <session_id> <message> [options]");
    return 1;
  }
  if (positionals.length > 2) {
    console.error(`Unexpected positional arguments: ${positionals.slice(2).join(" ")}`);
    return 1;
  }

  const [sessionId, message] = positionals;
  const body: Record<string, unknown> = {
    session_id: sessionId,
    message,
  };
  if (harness !== undefined) {
    body.harness = harness;
  }
  if (images.length > 0) {
    body.images = images;
  }
  if (title !== undefined) {
    body.title = title;
  }
  if (deliverAs !== undefined) {
    body.deliver_as = deliverAs;
  }
  if (timeoutMs !== undefined) {
    body.timeout_ms = timeoutMs;
  }

  const ctx = await ensureCliContext();
  const fetchTimeoutMs = Math.max((timeoutMs ?? 10_000) + 2_000, 5_000);
  const res = await fetchHubJson<SendApiResponse>(
    ctx,
    "/send",
    {
      method: "POST",
      headers: { "content-type": "application/json; charset=utf-8" },
      body: JSON.stringify(body),
    },
    fetchTimeoutMs,
  );

  if (!res.ok) {
    console.error(formatHttpFailure(ctx, res));
    return 1;
  }

  if (jsonOutput) {
    console.log(JSON.stringify(res.data, null, 2));
  } else {
    console.log(
      `Delivered to ${res.data.harness} session ${res.data.session_id} via ${res.data.delivery} (request_id=${res.data.request_id})`,
    );
  }
  return 0;
}

async function waitUntilHubStopped(
  port: number,
  host: string,
  hubStatePath: string,
  waitMs: number,
): Promise<boolean> {
  const deadline = Date.now() + waitMs;
  while (Date.now() < deadline) {
    const health = await probeHealthz(port, host, 200);
    if (!health && !existsSync(hubStatePath)) {
      return true;
    }
    await Bun.sleep(25);
  }
  return !(await probeHealthz(port, host, 200));
}

async function rawProbeHealthz(
  baseUrl: string,
  timeoutMs = 500,
): Promise<{ reachable: false } | { reachable: true; body: Record<string, unknown> | null }> {
  try {
    const res = await fetch(`${baseUrl}/healthz`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return { reachable: true, body: null };
    }
    const body = (await res.json()) as Record<string, unknown>;
    return { reachable: true, body: body && typeof body === "object" ? body : null };
  } catch {
    return { reachable: false };
  }
}

async function cmdStop(args: string[]): Promise<number> {
  let timeoutMs = 1500;
  let jsonOutput = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--json") {
      jsonOutput = true;
    } else if (arg === "--help" || arg === "-h") {
      printUsage();
      return 0;
    } else if (arg === "--timeout") {
      const taken = takeFlagValue(args, i, "--timeout");
      timeoutMs = parsePositiveIntFlag(taken.value, "--timeout");
      i = taken.nextIndex;
    } else {
      console.error(`Unknown option for stop: ${arg}`);
      return 1;
    }
  }

  const ctx = resolveCliContext();
  const hubStatePath = getHubStatePath(ctx.homeDir);

  const shutdownRes = await fetchHubJson<{ ok: boolean }>(
    ctx,
    "/internal/shutdown",
    { method: "POST" },
    timeoutMs,
  );

  if (shutdownRes.ok) {
    const stopped = await waitUntilHubStopped(ctx.port, ctx.host, hubStatePath, 1500);
    if (stopped) {
      if (jsonOutput) {
        console.log(JSON.stringify({ ok: true, method: "shutdown", port: ctx.port }, null, 2));
      } else {
        console.log(`live-push Hub stopped (${ctx.baseUrl})`);
      }
      return 0;
    }
  } else if (shutdownRes.status === 401) {
    console.error(formatHttpFailure(ctx, shutdownRes));
    return 1;
  }

  // Timeout or failure fallback: verify /healthz service & matching pid before killing
  const probe = await rawProbeHealthz(ctx.baseUrl, 500);
  if (!probe.reachable) {
    if (jsonOutput) {
      console.log(JSON.stringify({ ok: true, method: "already_stopped", port: ctx.port }, null, 2));
    } else {
      console.log(`live-push Hub is not running (${ctx.baseUrl})`);
    }
    return 0;
  }

  const health = probe.body as Partial<HealthzResponse> | null;
  const expectedPid = ctx.hubState?.pid;
  const serviceMatches = health?.ok === true && health?.service === "live-push-hub";
  const pidMatches =
    typeof health?.pid === "number" &&
    typeof expectedPid === "number" &&
    health.pid === expectedPid;

  if (!serviceMatches || !pidMatches) {
    console.error(
      `Refusing to terminate process at ${ctx.baseUrl}: /healthz service/pid (${String(health?.service)}/${String(health?.pid)}) did not match live-push-hub hub.json pid (${String(expectedPid)})`,
    );
    return 1;
  }

  try {
    process.kill(health.pid as number);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    console.error(`Failed to terminate Hub PID ${health.pid}: ${msg}`);
    return 1;
  }

  const stopped = await waitUntilHubStopped(ctx.port, ctx.host, hubStatePath, 1000);
  const current = readHubState(ctx.homeDir);
  if (current?.pid === expectedPid && current?.started_at === ctx.hubState?.started_at) {
    if (!stopped) {
      console.error(`Hub PID ${expectedPid} is still responding at ${ctx.baseUrl}`);
      return 1;
    }
    rmSync(hubStatePath, { force: true });
  }

  if (jsonOutput) {
    console.log(
      JSON.stringify({ ok: true, method: "pid_kill", pid: health.pid, port: ctx.port }, null, 2),
    );
  } else {
    console.log(`live-push Hub terminated (pid=${health.pid}, ${ctx.baseUrl})`);
  }
  return 0;
}

export async function runCli(argv: string[]): Promise<number> {
  const [command, ...rest] = argv;
  if (!command || command === "--help" || command === "-h") {
    printUsage();
    return command ? 0 : 1;
  }

  try {
    switch (command) {
      case "ensure":
        return await cmdEnsure(rest);
      case "status":
        return await cmdStatus(rest);
      case "stop":
        return await cmdStop(rest);
      case "list":
        return await cmdList(rest);
      case "send":
        return await cmdSend(rest);
      default:
        console.error(`Unknown command: ${command}`);
        printUsage();
        return 1;
    }
  } catch (err) {
    console.error(err instanceof Error ? err.message : String(err));
    return 1;
  }
}

if (import.meta.main) {
  const code = await runCli(process.argv.slice(2));
  process.exit(code);
}
