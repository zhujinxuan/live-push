import { homedir } from "node:os";
import path from "node:path";

export const DEFAULT_HUB_HOST = "127.0.0.1";
export const DEFAULT_HUB_PORT = 17321;
export const HUB_VERSION = "1.0.0";

export function resolveLivePushHome(homeDir?: string): string {
  if (homeDir && homeDir.trim().length > 0) {
    return path.resolve(homeDir);
  }
  const envHome = process.env.LIVE_PUSH_HOME;
  if (envHome && envHome.trim().length > 0) {
    return path.resolve(envHome);
  }
  return path.join(homedir(), ".live-push");
}

export function resolveHubPort(port?: number): number {
  return resolvePort(port, 1, "Hub client");
}

export function resolveHubBindPort(port?: number): number {
  return resolvePort(port, 0, "Hub bind");
}

function resolvePort(port: number | undefined, min: number, purpose: string): number {
  const configured = process.env.LIVE_PUSH_PORT?.trim();
  const resolved = port ?? (configured ? (/^\d+$/.test(configured) ? Number(configured) : NaN) : DEFAULT_HUB_PORT);
  if (!Number.isInteger(resolved) || resolved < min || resolved > 65535) {
    throw new Error(`${purpose} port must be an integer from ${min} through 65535`);
  }
  return resolved;
}

export function getTokenPath(homeDir: string): string {
  return path.join(homeDir, "token");
}

export function getHubStatePath(homeDir: string): string {
  return path.join(homeDir, "hub.json");
}

export function getRuntimeManifestPath(homeDir: string): string {
  return path.join(homeDir, "runtime.json");
}

export function getHubLogPath(homeDir: string): string {
  return path.join(homeDir, "hub.log");
}

export function getHubRotatedLogPath(homeDir: string): string {
  return path.join(homeDir, "hub.log.1");
}

export function normalizeWorkspacePath(raw: string): string {
  let value = raw.trim();
  if (!value) {
    return "";
  }

  if (/^file:\/\//i.test(value)) {
    try {
      const parsed = new URL(value);
      value = decodeURIComponent(parsed.pathname);
    } catch {
      value = value.replace(/^file:\/\/+/i, "/");
    }
    // Strip leading slash before Windows drive letter: /c:/... -> c:/...
    if (/^\/[A-Za-z]:/.test(value)) {
      value = value.slice(1);
    }
  }

  value = value.replaceAll("\\", "/");
  // Collapse multiple slashes (except UNC prefix if any, though workspace paths are drive/posix)
  value = value.replace(/\/+/g, "/");

  // Lowercase Windows drive letter
  if (/^[A-Za-z]:/.test(value)) {
    value = value[0].toLowerCase() + value.slice(1);
  }

  // Strip trailing slash unless root ("/" or "c:/")
  if (value.length > 1 && !/^[a-z]:\/$/.test(value)) {
    value = value.replace(/\/+$/, "");
  }

  return value;
}

export function workspaceMatches(queryRaw: string, candidateRaw: string): boolean {
  let q = normalizeWorkspacePath(queryRaw);
  let c = normalizeWorkspacePath(candidateRaw);
  if (!q || !c) {
    return false;
  }

  // Case-insensitive comparison for Windows drive paths
  if (/^[a-z]:\//.test(q) || /^[a-z]:\//.test(c)) {
    q = q.toLowerCase();
    c = c.toLowerCase();
  }

  if (q === "/" || /^[a-z]:\/$/.test(q)) {
    return c.startsWith(q);
  }

  return c === q || c.startsWith(`${q}/`);
}
