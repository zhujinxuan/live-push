import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { startHubServer, type HubServerHandle } from "../src/server";

const CLI_ENTRY = path.resolve(import.meta.dir, "..", "src", "cli.ts");
const HUB_ENTRY = path.resolve(import.meta.dir, "..", "src", "server.ts");
const BUN_EXE = process.execPath;

const tempDirs: string[] = [];
const spawnedHubs: Array<{ homeDir: string; port: number }> = [];
const inProcessHubs: HubServerHandle[] = [];
const extraPids: number[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "live-push-cli-test-"));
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

async function runCli(
  args: string[],
  envOverrides: { homeDir: string; port: number; extra?: Record<string, string> },
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const proc = Bun.spawn([BUN_EXE, CLI_ENTRY, ...args], {
    env: {
      ...process.env,
      LIVE_PUSH_HOME: envOverrides.homeDir,
      LIVE_PUSH_PORT: String(envOverrides.port),
      LIVE_PUSH_BUN: BUN_EXE,
      LIVE_PUSH_HUB_ENTRY: HUB_ENTRY,
      ...(envOverrides.extra ?? {}),
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const [exitCode, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exitCode, stdout, stderr };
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
      // ignore
    }
  }
}

afterEach(async () => {
  while (extraPids.length > 0) {
    const pid = extraPids.pop()!;
    try {
      process.kill(pid);
    } catch {
      // ignore
    }
  }
  while (spawnedHubs.length > 0) {
    const target = spawnedHubs.pop()!;
    await shutdownSpawnedHub(target.homeDir, target.port);
  }
  while (inProcessHubs.length > 0) {
    const hub = inProcessHubs.pop()!;
    await hub.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("live-push CLI", () => {
  test("ensure starts Hub when offline, reuses when online, and supports --json", async () => {
    const homeDir = makeTempHome();
    const port = reserveFreePort();
    spawnedHubs.push({ homeDir, port });

    const first = await runCli(["ensure", "--json"], { homeDir, port });
    expect(first.exitCode).toBe(0);
    const firstJson = JSON.parse(first.stdout) as {
      ok: boolean;
      started: boolean;
      health: { service: string; pid: number; port: number };
    };
    expect(firstJson.ok).toBe(true);
    expect(firstJson.started).toBe(true);
    expect(firstJson.health.service).toBe("live-push-hub");
    expect(firstJson.health.port).toBe(port);

    const second = await runCli(["ensure"], { homeDir, port });
    expect(second.exitCode).toBe(0);
    expect(second.stdout).toContain(String(port));
    expect(second.stdout).toContain(String(firstJson.health.pid));
    expect(second.stdout.toLowerCase()).toContain("reused");
  });

  test("does not use port 0 as a client destination even with a running isolated Hub", async () => {
    const homeDir = makeTempHome();
    const hub = await startHubServer({ homeDir, port: 0 });
    inProcessHubs.push(hub);

    const status = await runCli(["status"], { homeDir, port: 0 });

    expect(status.exitCode).toBe(1);
    expect(status.stderr).toMatch(/client port.*1.*65535/i);
  });

  test("status reports health and session counts when online, and exits non-zero when offline or unauthorized", async () => {
    const homeDir = makeTempHome();
    const port = reserveFreePort();

    // 1. Offline -> non-zero exit + clear offline message
    const offline = await runCli(["status"], { homeDir, port });
    expect(offline.exitCode).not.toBe(0);
    expect(offline.stderr.toLowerCase()).toContain("offline");

    // 2. Start real Hub with 1 connected omp session
    const hub = await startHubServer({ homeDir, port: 0 });
    inProcessHubs.push(hub);

    const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/register`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ type: "auth", token: hub.token }));
        ws.send(
          JSON.stringify({
            type: "register",
            role: "omp-session",
            session_id: "omp-status-1",
            cwd: "C:\\Work\\alpha",
            title: "Alpha Session",
            pid: 4321,
          }),
        );
        setTimeout(resolve, 40);
      });
      ws.addEventListener("error", () => reject(new Error("ws error")));
    });

    try {
      const online = await runCli(["status"], { homeDir, port: hub.port });
      expect(online.exitCode).toBe(0);
      expect(online.stdout).toContain(String(hub.port));
      expect(online.stdout).toContain("1");
      expect(online.stdout).toContain("omp");

      const onlineJson = await runCli(["status", "--json"], { homeDir, port: hub.port });
      expect(onlineJson.exitCode).toBe(0);
      const parsed = JSON.parse(onlineJson.stdout) as {
        ok: boolean;
        health: { pid: number; port: number };
        sessions_count: number;
        counts: { omp: number; antigravity: number };
      };
      expect(parsed.ok).toBe(true);
      expect(parsed.health.port).toBe(hub.port);
      expect(parsed.sessions_count).toBe(1);
      expect(parsed.counts.omp).toBe(1);
      expect(parsed.counts.antigravity).toBe(0);

      // 3. Invalid token -> 401 non-zero exit
      writeFileSync(path.join(homeDir, "token"), "wrong-token\n", "utf8");
      const unauth = await runCli(["status"], { homeDir, port: hub.port });
      expect(unauth.exitCode).not.toBe(0);
      expect(unauth.stderr).toContain("401");
    } finally {
      ws.close();
    }
  });

  test("list starts an offline Hub and queries /sessions with workspace and harness filters", async () => {
    const homeDir = makeTempHome();
    const freePort = reserveFreePort();

    const coldHome = makeTempHome();
    spawnedHubs.push({ homeDir: coldHome, port: freePort });
    const cold = await runCli(["list", "--json"], { homeDir: coldHome, port: freePort });
    expect(cold.exitCode).toBe(0);
    expect(JSON.parse(cold.stdout)).toEqual({ sessions: [] });

    const hub = await startHubServer({
      homeDir,
      port: 0,
      hooks: {
        getExtraSessions: () => [
          {
            harness: "antigravity",
            session_id: "ag-conv-1",
            cwd: "c:/work/beta",
            workspace_paths: ["c:/work/beta"],
            title: "Beta Ag",
            last_active_at: "2026-12-06T01:00:00.000Z",
          },
        ],
      },
    });
    inProcessHubs.push(hub);

    const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/register`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ type: "auth", token: hub.token }));
        ws.send(
          JSON.stringify({
            type: "register",
            role: "omp-session",
            session_id: "omp-list-1",
            cwd: "C:\\Work\\alpha\\sub",
            title: "Alpha Sub",
            pid: 7777,
          }),
        );
        setTimeout(resolve, 40);
      });
      ws.addEventListener("error", () => reject(new Error("ws error")));
    });

    try {
      // Table output with all sessions
      const tableRes = await runCli(["list"], { homeDir, port: hub.port });
      expect(tableRes.exitCode).toBe(0);
      expect(tableRes.stdout).toContain("omp-list-1");
      expect(tableRes.stdout).toContain("ag-conv-1");
      expect(tableRes.stdout).toContain("Alpha Sub");

      // --workspace filter (parent folder matches subdirectory)
      const wsJson = await runCli(["list", "--workspace", "C:\\Work\\alpha", "--json"], {
        homeDir,
        port: hub.port,
      });
      expect(wsJson.exitCode).toBe(0);
      const wsData = JSON.parse(wsJson.stdout) as { sessions: Array<{ session_id: string }> };
      expect(wsData.sessions.map((s) => s.session_id)).toEqual(["omp-list-1"]);

      // --harness antigravity filter
      const agJson = await runCli(["list", "--harness", "antigravity", "--json"], {
        homeDir,
        port: hub.port,
      });
      expect(agJson.exitCode).toBe(0);
      const agData = JSON.parse(agJson.stdout) as { sessions: Array<{ session_id: string }> };
      expect(agData.sessions.map((s) => s.session_id)).toEqual(["ag-conv-1"]);

      // Invalid --harness option -> non-zero exit
      const badHarness = await runCli(["list", "--harness", "unknown"], {
        homeDir,
        port: hub.port,
      });
      expect(badHarness.exitCode).not.toBe(0);
    } finally {
      ws.close();
    }
  });

  test("send starts an offline Hub, delivers messages verbatim and surfaces Hub errors", async () => {
    const homeDir = makeTempHome();
    const freePort = reserveFreePort();

    const coldHome = makeTempHome();
    spawnedHubs.push({ homeDir: coldHome, port: freePort });
    const cold = await runCli(["send", "sess-1", "hello"], { homeDir: coldHome, port: freePort });
    expect(cold.exitCode).not.toBe(0);
    expect(cold.stderr).toContain("404");

    const hub = await startHubServer({ homeDir, port: 0 });
    inProcessHubs.push(hub);

    // Create two valid tiny PNG images in temp home
    const img1 = path.join(homeDir, "shot1.png");
    const img2 = path.join(homeDir, "shot2.jpeg");
    writeFileSync(img1, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(img2, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));

    const receivedFrames: Array<Record<string, unknown>> = [];
    let ackMode: "ok" | "fail" | "silent" = "ok";

    const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/register`);
    await new Promise<void>((resolve, reject) => {
      ws.addEventListener("open", () => {
        ws.send(JSON.stringify({ type: "auth", token: hub.token }));
        ws.send(
          JSON.stringify({
            type: "register",
            role: "omp-session",
            session_id: "omp-send-1",
            cwd: "C:\\Work\\send",
            pid: 9001,
          }),
        );
        setTimeout(resolve, 40);
      });
      ws.addEventListener("message", (ev) => {
        const frame = JSON.parse(String(ev.data)) as Record<string, unknown>;
        if (frame.type === "send") {
          receivedFrames.push(frame);
          if (ackMode === "ok") {
            ws.send(
              JSON.stringify({
                type: "ack",
                request_id: frame.request_id,
                ok: true,
                delivery: frame.deliver_as === "auto" ? "prompt" : frame.deliver_as,
              }),
            );
          } else if (ackMode === "fail") {
            ws.send(
              JSON.stringify({
                type: "ack",
                request_id: frame.request_id,
                ok: false,
                error: "tui rejected prompt",
              }),
            );
          }
          // "silent" intentionally does not reply -> triggers 504 timeout
        }
      });
      ws.addEventListener("error", () => reject(new Error("ws error")));
    });

    try {
      // 200 OK with multiple --image, --title, --deliver, --harness, --timeout
      const okRes = await runCli(
        [
          "send",
          "omp-send-1",
          "Check these screenshots",
          "--harness",
          "omp",
          "--image",
          img1,
          "--image",
          img2,
          "--title",
          "Review UI",
          "--deliver",
          "followUp",
          "--timeout",
          "3000",
        ],
        { homeDir, port: hub.port },
      );
      expect(okRes.exitCode).toBe(0);
      expect(okRes.stdout).toContain("omp-send-1");
      expect(okRes.stdout).toContain("followUp");
      expect(receivedFrames).toHaveLength(1);
      expect(receivedFrames[0].images).toEqual([img1, img2]);
      expect(receivedFrames[0].title).toBe("Review UI");
      expect(receivedFrames[0].deliver_as).toBe("followUp");

      const literal = await runCli(["send", "--", "omp-send-1", "--help"], { homeDir, port: hub.port });
      expect(literal.exitCode).toBe(0);
      expect(receivedFrames[1]?.message).toBe("--help");

      // 400 Invalid Request (non-existent image file)
      const badReq = await runCli(
        ["send", "omp-send-1", "hi", "--image", path.join(homeDir, "missing.png")],
        { homeDir, port: hub.port },
      );
      expect(badReq.exitCode).not.toBe(0);
      expect(badReq.stderr).toContain("400");

      // 404 Session Not Found
      const notFound = await runCli(["send", "no-such-session", "hi"], {
        homeDir,
        port: hub.port,
      });
      expect(notFound.exitCode).not.toBe(0);
      expect(notFound.stderr).toContain("404");

      // 409 Harness Worker Offline
      const conflict = await runCli(
        ["send", "ag-missing", "hi", "--harness", "antigravity"],
        { homeDir, port: hub.port },
      );
      expect(conflict.exitCode).not.toBe(0);
      expect(conflict.stderr).toContain("409");

      // 502 Delivery Failed
      ackMode = "fail";
      const badGateway = await runCli(["send", "omp-send-1", "hi"], {
        homeDir,
        port: hub.port,
      });
      expect(badGateway.exitCode).not.toBe(0);
      expect(badGateway.stderr).toContain("502");

      // 504 Timeout
      ackMode = "silent";
      const timedOut = await runCli(
        ["send", "omp-send-1", "hi", "--timeout", "120"],
        { homeDir, port: hub.port },
      );
      expect(timedOut.exitCode).not.toBe(0);
      expect(timedOut.stderr).toContain("504");

      // 401 Unauthorized
      writeFileSync(path.join(homeDir, "token"), "bad-token\n", "utf8");
      const unauth = await runCli(["send", "omp-send-1", "hi"], {
        homeDir,
        port: hub.port,
      });
      expect(unauth.exitCode).not.toBe(0);
      expect(unauth.stderr).toContain("401");
    } finally {
      ws.close();
    }
  });

  test("stop shuts down real Hub via /internal/shutdown and cleans up hub.json", async () => {
    const homeDir = makeTempHome();
    const port = reserveFreePort();
    spawnedHubs.push({ homeDir, port });

    const ensured = await runCli(["ensure", "--json"], { homeDir, port });
    expect(ensured.exitCode).toBe(0);
    const hubJsonPath = path.join(homeDir, "hub.json");
    expect(existsSync(hubJsonPath)).toBe(true);

    const stopped = await runCli(["stop"], { homeDir, port });
    expect(stopped.exitCode).toBe(0);
    expect(existsSync(hubJsonPath)).toBe(false);

    // Status should now report offline
    const statusAfter = await runCli(["status"], { homeDir, port });
    expect(statusAfter.exitCode).not.toBe(0);
    expect(statusAfter.stderr.toLowerCase()).toContain("offline");
  });

  test("stop falls back to verified /healthz PID kill when /internal/shutdown times out, and refuses kill on PID/service mismatch", async () => {
    const homeDir = makeTempHome();
    const port = reserveFreePort();
    writeFileSync(path.join(homeDir, "token"), "test-token\n", "utf8");

    // Spawn a child Bun process whose /internal/shutdown hangs, while /healthz matches pid & service
    const hangScript = path.join(homeDir, "hung-hub.ts");
    writeFileSync(
      hangScript,
      `Bun.serve({
        hostname: "127.0.0.1",
        port: ${port},
        fetch(req) {
          const url = new URL(req.url);
          if (url.pathname === "/healthz") {
            return Response.json({ ok: true, service: "live-push-hub", version: "1.0.0", pid: process.pid, port: ${port} });
          }
          if (url.pathname === "/internal/shutdown") {
            return new Promise(() => {}); // hang indefinitely
          }
          return new Response("not found", { status: 404 });
        },
      });`,
      "utf8",
    );

    const child = Bun.spawn([BUN_EXE, hangScript], { stdout: "pipe", stderr: "pipe" });
    extraPids.push(child.pid);

    // Wait for child HTTP server to be ready
    const readyDeadline = Date.now() + 3000;
    while (Date.now() < readyDeadline) {
      try {
        const res = await fetch(`http://127.0.0.1:${port}/healthz`);
        if (res.ok) break;
      } catch {
        await Bun.sleep(25);
      }
    }

    const hubJsonPath = path.join(homeDir, "hub.json");
    writeFileSync(
      hubJsonPath,
      JSON.stringify({ pid: child.pid, port, version: "1.0.0", started_at: new Date().toISOString() }),
      "utf8",
    );

    // A registered Worker can restart the Hub before the stop CLI finishes its fallback.
    const replacementStarted = child.exited.then(() => startHubServer({ homeDir, port }));
    const stopRes = await runCli(["stop", "--timeout", "150"], { homeDir, port });
    expect(stopRes.exitCode).toBe(0);
    const replacement = await replacementStarted;
    inProcessHubs.push(replacement);
    expect(JSON.parse(readFileSync(hubJsonPath, "utf8")).pid).toBe(process.pid);

    // Verify child actually exited
    const exited = await Promise.race([
      child.exited.then(() => true),
      Bun.sleep(1500).then(() => false),
    ]);
    expect(exited).toBe(true);

    // Now test mismatch guard: server returns wrong service or mismatched pid -> must NOT kill
    const port2 = reserveFreePort();
    const mismatchScript = path.join(homeDir, "mismatch-hub.ts");
    writeFileSync(
      mismatchScript,
      `Bun.serve({
        hostname: "127.0.0.1",
        port: ${port2},
        fetch(req) {
          const url = new URL(req.url);
          if (url.pathname === "/healthz") {
            return Response.json({ ok: true, service: "not-live-push", version: "1.0.0", pid: process.pid, port: ${port2} });
          }
          if (url.pathname === "/internal/shutdown") {
            return new Response("fail", { status: 500 });
          }
          return new Response("not found", { status: 404 });
        },
      });`,
      "utf8",
    );
    const child2 = Bun.spawn([BUN_EXE, mismatchScript], { stdout: "pipe", stderr: "pipe" });
    extraPids.push(child2.pid);

    const ready2 = Date.now() + 3000;
    while (Date.now() < ready2) {
      try {
        const res = await fetch(`http://127.0.0.1:${port2}/healthz`);
        if (res.ok) break;
      } catch {
        await Bun.sleep(25);
      }
    }

    writeFileSync(
      hubJsonPath,
      JSON.stringify({ pid: child2.pid, port: port2, version: "1.0.0", started_at: new Date().toISOString() }),
      "utf8",
    );

    const mismatchRes = await runCli(["stop", "--timeout", "150"], { homeDir, port: port2 });
    expect(mismatchRes.exitCode).not.toBe(0);
    expect(existsSync(hubJsonPath)).toBe(true);

    // Verify child2 is still alive (was NOT killed)
    const stillAlive = await Promise.race([
      child2.exited.then(() => false),
      Bun.sleep(150).then(() => true),
    ]);
    expect(stillAlive).toBe(true);

    // Also test PID mismatch even when service is "live-push-hub"
    const port3 = reserveFreePort();
    const pidMismatchScript = path.join(homeDir, "pid-mismatch-hub.ts");
    writeFileSync(
      pidMismatchScript,
      `Bun.serve({
        hostname: "127.0.0.1",
        port: ${port3},
        fetch(req) {
          const url = new URL(req.url);
          if (url.pathname === "/healthz") {
            return Response.json({ ok: true, service: "live-push-hub", version: "1.0.0", pid: process.pid, port: ${port3} });
          }
          if (url.pathname === "/internal/shutdown") {
            return new Response("fail", { status: 500 });
          }
          return new Response("not found", { status: 404 });
        },
      });`,
      "utf8",
    );
    const child3 = Bun.spawn([BUN_EXE, pidMismatchScript], { stdout: "pipe", stderr: "pipe" });
    extraPids.push(child3.pid);

    const ready3 = Date.now() + 3000;
    while (Date.now() < ready3) {
      try {
        const res = await fetch(`http://127.0.0.1:${port3}/healthz`);
        if (res.ok) break;
      } catch {
        await Bun.sleep(25);
      }
    }

    writeFileSync(
      hubJsonPath,
      JSON.stringify({ pid: child3.pid + 99999, port: port3, version: "1.0.0", started_at: new Date().toISOString() }),
      "utf8",
    );

    const pidMismatchRes = await runCli(["stop", "--timeout", "150"], { homeDir, port: port3 });
    expect(pidMismatchRes.exitCode).not.toBe(0);
    const child3StillAlive = await Promise.race([
      child3.exited.then(() => false),
      Bun.sleep(150).then(() => true),
    ]);
    expect(child3StillAlive).toBe(true);
  });
});
