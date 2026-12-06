import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import {
  DEFAULT_HUB_HOST,
  getRuntimeManifestPath,
  resolveHubPort,
  resolveLivePushHome,
} from "./paths";
import type { HealthzResponse, RuntimeManifest } from "./types";

export interface EnsureHubOptions {
  homeDir?: string;
  port?: number;
  bunPath?: string;
  hubEntry?: string;
  probeTimeoutMs?: number;
  pollTimeoutMs?: number;
  pollIntervalMs?: number;
}

export interface ResolvedRuntime {
  bunPath: string;
  hubEntry: string;
}

export interface EnsureHubResult {
  ok: true;
  started: boolean;
  health: HealthzResponse;
}

function nonEmpty(value: string | undefined | null): string | undefined {
  if (typeof value === "string" && value.trim().length > 0) {
    return value.trim();
  }
  return undefined;
}

function readRuntimeManifest(homeDir: string): RuntimeManifest | null {
  const manifestPath = getRuntimeManifestPath(homeDir);
  if (!existsSync(manifestPath)) {
    return null;
  }
  try {
    const parsed = JSON.parse(readFileSync(manifestPath, "utf8")) as RuntimeManifest;
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function resolveRuntime(options: Pick<EnsureHubOptions, "homeDir" | "bunPath" | "hubEntry"> = {}): ResolvedRuntime {
  const homeDir = resolveLivePushHome(options.homeDir);
  const manifest = readRuntimeManifest(homeDir);

  const bunPath =
    nonEmpty(options.bunPath) ??
    nonEmpty(process.env.LIVE_PUSH_BUN) ??
    nonEmpty(manifest?.bun_path) ??
    Bun.which("bun") ??
    "bun";

  const hubEntry =
    nonEmpty(options.hubEntry) ??
    nonEmpty(process.env.LIVE_PUSH_HUB_ENTRY) ??
    nonEmpty(manifest?.hub_entry) ??
    path.resolve(import.meta.dir, "server.ts");

  return { bunPath, hubEntry };
}

export async function probeHealthz(
  port: number,
  host = DEFAULT_HUB_HOST,
  timeoutMs = 500,
): Promise<HealthzResponse | null> {
  try {
    const res = await fetch(`http://${host}:${port}/healthz`, {
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) {
      return null;
    }
    const body = (await res.json()) as Partial<HealthzResponse>;
    if (body && body.ok === true && body.service === "live-push-hub") {
      return body as HealthzResponse;
    }
    return null;
  } catch {
    return null;
  }
}

export async function ensureHub(options: EnsureHubOptions = {}): Promise<EnsureHubResult> {
  const port = resolveHubPort(options.port);
  const homeDir = resolveLivePushHome(options.homeDir);
  const host = DEFAULT_HUB_HOST;
  const probeTimeoutMs = options.probeTimeoutMs ?? 500;
  const pollTimeoutMs = options.pollTimeoutMs ?? 3000;
  const pollIntervalMs = options.pollIntervalMs ?? 50;

  const existing = await probeHealthz(port, host, probeTimeoutMs);
  if (existing) {
    return { ok: true, started: false, health: existing };
  }

  const { bunPath, hubEntry } = resolveRuntime({
    homeDir,
    bunPath: options.bunPath,
    hubEntry: options.hubEntry,
  });

  let spawnError: Error | null = null;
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

  const deadline = Date.now() + pollTimeoutMs;
  while (Date.now() < deadline) {
    if (spawnError) {
      throw new Error(`Failed to spawn live-push-hub (${bunPath} ${hubEntry}): ${spawnError.message}`);
    }
    const health = await probeHealthz(port, host, probeTimeoutMs);
    if (health) {
      return { ok: true, started: true, health };
    }
    await Bun.sleep(pollIntervalMs);
  }

  throw new Error(`Timed out waiting ${pollTimeoutMs}ms for live-push-hub on ${host}:${port}`);
}
