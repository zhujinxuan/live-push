import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ensureHub, resolveRuntime } from "../src/ensure-hub";

const runtime = {
  bunPath: process.execPath,
  hubEntry: path.resolve(import.meta.dir, "..", "src", "server.ts"),
};
const tempDirs: string[] = [];
const spawnedHubs: Array<{ homeDir: string; port: number }> = [];

function makeTempHome(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "live-push-ensure-test-"));
  tempDirs.push(dir);
  return dir;
}

function reserveFreePort(): number {
  const s = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch() {
      return new Response("ok");
    },
  });
  const port = s.port!;
  s.stop(true);
  return port;
}

async function shutdownSpawnedHub(homeDir: string, port: number): Promise<void> {
  const tokenPath = path.join(homeDir, "token");
  if (existsSync(tokenPath)) {
    const token = readFileSync(tokenPath, "utf8").trim();
    try {
      await fetch(`http://127.0.0.1:${port}/internal/shutdown`, {
        method: "POST",
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(1000),
      });
      await Bun.sleep(60);
    } catch {
      // fallback below
    }
  }
  const hubJsonPath = path.join(homeDir, "hub.json");
  if (existsSync(hubJsonPath)) {
    try {
      const state = JSON.parse(readFileSync(hubJsonPath, "utf8")) as { pid?: number };
      if (typeof state.pid === "number") {
        process.kill(state.pid);
      }
    } catch {
      // ignore if already dead
    }
  }
}

afterEach(async () => {
  while (spawnedHubs.length > 0) {
    const target = spawnedHubs.pop()!;
    await shutdownSpawnedHub(target.homeDir, target.port);
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("ensure-hub", () => {
  test("resolves runtime in order: env overrides -> runtime.json -> PATH fallback", () => {
    const homeDir = makeTempHome();
    const manifestPath = path.join(homeDir, "runtime.json");
    writeFileSync(
      manifestPath,
      JSON.stringify({
        bun_path: "C:\\manifest\\bun.exe",
        hub_entry: "C:\\manifest\\server.ts",
      }),
      "utf8",
    );

    const prevBun = process.env.LIVE_PUSH_BUN;
    const prevEntry = process.env.LIVE_PUSH_HUB_ENTRY;
    try {
      // 1. Env overrides win over runtime.json
      process.env.LIVE_PUSH_BUN = "C:\\env\\bun.exe";
      process.env.LIVE_PUSH_HUB_ENTRY = "C:\\env\\server.ts";
      const fromEnv = resolveRuntime({ homeDir });
      expect(fromEnv.bunPath).toBe("C:\\env\\bun.exe");
      expect(fromEnv.hubEntry).toBe("C:\\env\\server.ts");

      // 2. runtime.json wins over PATH when env overrides are absent
      delete process.env.LIVE_PUSH_BUN;
      delete process.env.LIVE_PUSH_HUB_ENTRY;
      const fromManifest = resolveRuntime({ homeDir });
      expect(fromManifest.bunPath).toBe("C:\\manifest\\bun.exe");
      expect(fromManifest.hubEntry).toBe("C:\\manifest\\server.ts");

      // 3. Fallback when neither env nor runtime.json exists
      const emptyHome = makeTempHome();
      const fromFallback = resolveRuntime({ homeDir: emptyHome });
      expect(fromFallback.bunPath.length).toBeGreaterThan(0);
      expect(fromFallback.hubEntry.endsWith(path.join("hub", "src", "server.ts"))).toBe(true);
    } finally {
      if (prevBun === undefined) delete process.env.LIVE_PUSH_BUN;
      else process.env.LIVE_PUSH_BUN = prevBun;
      if (prevEntry === undefined) delete process.env.LIVE_PUSH_HUB_ENTRY;
      else process.env.LIVE_PUSH_HUB_ENTRY = prevEntry;
    }
  });

  test("rejects port 0 for a client instead of spawning a Hub it cannot address", async () => {
    const homeDir = makeTempHome();
    await expect(
      ensureHub({ homeDir, port: 0, bunPath: path.join(homeDir, "nonexistent-bun") }),
    ).rejects.toThrow(/client port.*1.*65535/i);
    expect(existsSync(path.join(homeDir, "hub.json"))).toBe(false);
  });

  test("spawns detached windowless Hub when offline, reuses when online, and shuts down cleanly", async () => {
    const homeDir = makeTempHome();
    const port = reserveFreePort();
    spawnedHubs.push({ homeDir, port });

    const first = await ensureHub({ ...runtime, homeDir, port });
    expect(first.ok).toBe(true);
    expect(first.started).toBe(true);
    expect(first.health.service).toBe("live-push-hub");
    expect(first.health.port).toBe(port);
    expect(first.health.pid).not.toBe(process.pid);

    const hubJsonPath = path.join(homeDir, "hub.json");
    expect(existsSync(hubJsonPath)).toBe(true);
    const state = JSON.parse(readFileSync(hubJsonPath, "utf8")) as { pid: number };
    expect(state.pid).toBe(first.health.pid);

    // Second call probes /healthz and reuses immediately
    const second = await ensureHub({ ...runtime, homeDir, port });
    expect(second.ok).toBe(true);
    expect(second.started).toBe(false);
    expect(second.health.pid).toBe(first.health.pid);

    // Graceful shutdown via /internal/shutdown cleans up hub.json
    const token = readFileSync(path.join(homeDir, "token"), "utf8").trim();
    const stopRes = await fetch(`http://127.0.0.1:${port}/internal/shutdown`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(stopRes.status).toBe(200);
    await Bun.sleep(100);
    expect(existsSync(hubJsonPath)).toBe(false);
  });

  test("handles concurrent ensureHub EADDRINUSE races safely and loser server.ts exits 0", async () => {
    const homeDir = makeTempHome();
    const port = reserveFreePort();
    spawnedHubs.push({ homeDir, port });

    // Launch 3 concurrent ensureHub calls while offline
    const results = await Promise.all([
      ensureHub({ ...runtime, homeDir, port }),
      ensureHub({ ...runtime, homeDir, port }),
      ensureHub({ ...runtime, homeDir, port }),
    ]);

    const pids = new Set(results.map((r) => r.health.pid));
    expect(pids.size).toBe(1);
    for (const r of results) {
      expect(r.ok).toBe(true);
      expect(r.health.service).toBe("live-push-hub");
      expect(r.health.port).toBe(port);
    }

    const winnerPid = results[0].health.pid;

    // Directly spawn a competing server.ts on the same port -> loser catches EADDRINUSE, confirms /healthz, exits 0
    const loser = Bun.spawn([runtime.bunPath, runtime.hubEntry], {
      env: {
        ...process.env,
        LIVE_PUSH_HOME: homeDir,
        LIVE_PUSH_PORT: String(port),
      },
      stdout: "pipe",
      stderr: "pipe",
    });
    const exitCode = await loser.exited;
    expect(exitCode).toBe(0);

    // Winner's hub.json is untouched
    const hubJson = JSON.parse(readFileSync(path.join(homeDir, "hub.json"), "utf8")) as { pid: number };
    expect(hubJson.pid).toBe(winnerPid);
    const token = readFileSync(path.join(homeDir, "token"), "utf8").trim();
    const sessions = await fetch(`http://127.0.0.1:${port}/sessions`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(sessions.status).toBe(200);
  });

  test("server.ts exits non-zero when EADDRINUSE is held by a non-live-push-hub service", async () => {
    const homeDir = makeTempHome();
    const fakeServer = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch() {
        return new Response(JSON.stringify({ ok: true, service: "some-other-service" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      },
    });

    try {
      const proc = Bun.spawn([runtime.bunPath, runtime.hubEntry], {
        env: {
          ...process.env,
          LIVE_PUSH_HOME: homeDir,
          LIVE_PUSH_PORT: String(fakeServer.port),
        },
        stdout: "pipe",
        stderr: "pipe",
      });
      const exitCode = await proc.exited;
      expect(exitCode).not.toBe(0);
      expect(existsSync(path.join(homeDir, "token"))).toBe(false);
    } finally {
      fakeServer.stop(true);
    }
  });
});
