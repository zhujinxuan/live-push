import { afterEach, describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { connect as netConnect, type Socket } from "node:net";
import { tmpdir, userInfo } from "node:os";
import path from "node:path";
import { HubLogger } from "../src/logger";
import { startHubServer, type HubServerHandle } from "../src/server";

const tempDirs: string[] = [];
const activeHubs: HubServerHandle[] = [];

function makeTempHome(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "live-push-hub-test-"));
  tempDirs.push(dir);
  return dir;
}

function waitForWsOpen(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.OPEN) {
    return Promise.resolve();
  }
  return new Promise((resolve, reject) => {
    ws.addEventListener("open", () => resolve(), { once: true });
    ws.addEventListener("error", () => reject(new Error("WebSocket error before open")), {
      once: true,
    });
  });
}

function waitForWsClose(ws: WebSocket): Promise<{ code: number; reason: string }> {
  if (ws.readyState === WebSocket.CLOSED) {
    return Promise.resolve({ code: 1005, reason: "" });
  }
  return new Promise((resolve) => {
    ws.addEventListener(
      "close",
      (ev) => resolve({ code: ev.code, reason: ev.reason }),
      { once: true },
    );
  });
}

function sendMaskedTextFrame(socket: Socket, text: string): void {
  const payload = Buffer.from(text, "utf8");
  const mask = randomBytes(4);
  const header =
    payload.length < 126
      ? Buffer.from([0x81, 0x80 | payload.length])
      : Buffer.from([0x81, 0x80 | 126, (payload.length >> 8) & 0xff, payload.length & 0xff]);
  const masked = Buffer.alloc(payload.length);
  for (let i = 0; i < payload.length; i++) {
    masked[i] = payload[i] ^ mask[i % 4];
  }
  socket.write(Buffer.concat([header, mask, masked]));
}

function openSilentRawWs(port: number, token: string): Promise<Socket> {
  return new Promise((resolve, reject) => {
    const key = randomBytes(16).toString("base64");
    const socket = netConnect({ host: "127.0.0.1", port }, () => {
      const req = [
        "GET /register HTTP/1.1",
        `Host: 127.0.0.1:${port}`,
        "Upgrade: websocket",
        "Connection: Upgrade",
        `Sec-WebSocket-Key: ${key}`,
        "Sec-WebSocket-Version: 13",
        `Authorization: Bearer ${token}`,
        "",
        "",
      ].join("\r\n");
      socket.write(req);
    });
    let buf = "";
    const onData = (chunk: Buffer) => {
      buf += chunk.toString("latin1");
      if (buf.includes("\r\n\r\n")) {
        socket.off("data", onData);
        const expectedAccept = createHash("sha1")
          .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
          .digest("base64");
        if (buf.includes(expectedAccept)) {
          resolve(socket);
        } else {
          reject(new Error(`WS handshake failed: ${buf}`));
        }
      }
    };
    socket.on("data", onData);
    socket.on("error", reject);
  });
}

afterEach(async () => {
  while (activeHubs.length > 0) {
    const hub = activeHubs.pop()!;
    await hub.stop();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("Hub HTTP & lifecycle", () => {
  test("boots on 127.0.0.1:0, generates Bearer token with Windows ACL, writes hub.json, enforces auth, and shuts down cleanly", async () => {
    const homeDir = makeTempHome();
    const hub = await startHubServer({ homeDir, port: 0 });
    activeHubs.push(hub);

    expect(hub.host).toBe("127.0.0.1");
    expect(hub.port).toBeGreaterThan(0);

    // Token file is 32-byte random hex (64 chars)
    const tokenPath = path.join(homeDir, "token");
    expect(existsSync(tokenPath)).toBe(true);
    const token = readFileSync(tokenPath, "utf8").trim();
    expect(token).toMatch(/^[0-9a-f]{64}$/);

    // On Windows, verify icacls removed inheritance and restricted access to current user
    if (process.platform === "win32") {
      const aclProc = Bun.spawnSync(["icacls", tokenPath], {
        stdout: "pipe",
        stderr: "pipe",
      });
      expect(aclProc.exitCode).toBe(0);
      const aclOut = aclProc.stdout.toString("utf8");
      const currentUser = userInfo().username;
      expect(aclOut.toLowerCase()).toContain(currentUser.toLowerCase());
      expect(aclOut).not.toContain("(I)");
    }

    // hub.json exists with expected fields
    const hubJsonPath = path.join(homeDir, "hub.json");
    expect(existsSync(hubJsonPath)).toBe(true);
    const hubJson = JSON.parse(readFileSync(hubJsonPath, "utf8"));
    expect(hubJson.pid).toBe(process.pid);
    expect(hubJson.port).toBe(hub.port);
    expect(hubJson.version).toBe("1.0.0");
    expect(typeof hubJson.started_at).toBe("string");

    // GET /healthz is unauthenticated
    const healthRes = await fetch(`http://127.0.0.1:${hub.port}/healthz`);
    expect(healthRes.status).toBe(200);
    const health = await healthRes.json();
    expect(health).toEqual({
      ok: true,
      service: "live-push-hub",
      version: "1.0.0",
      pid: process.pid,
      port: hub.port,
    });

    // Protected route rejects missing or wrong Bearer token with 401
    const unauthRes = await fetch(`http://127.0.0.1:${hub.port}/sessions`);
    expect(unauthRes.status).toBe(401);
    expect(await unauthRes.json()).toEqual({ ok: false, error: "unauthorized" });

    const badAuthRes = await fetch(`http://127.0.0.1:${hub.port}/sessions`, {
      headers: { Authorization: "Bearer wrong-token" },
    });
    expect(badAuthRes.status).toBe(401);

    const plainRegister = await fetch(`http://127.0.0.1:${hub.port}/register`);
    expect(plainRegister.status).toBe(401);

    // Authorized GET /sessions succeeds
    const sessionsRes = await fetch(`http://127.0.0.1:${hub.port}/sessions`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(sessionsRes.status).toBe(200);
    expect(await sessionsRes.json()).toEqual({ sessions: [] });

    // POST /internal/shutdown requires auth and removes hub.json
    const unauthStop = await fetch(`http://127.0.0.1:${hub.port}/internal/shutdown`, {
      method: "POST",
    });
    expect(unauthStop.status).toBe(401);

    const stopRes = await fetch(`http://127.0.0.1:${hub.port}/internal/shutdown`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(stopRes.status).toBe(200);
    expect(await stopRes.json()).toEqual({ ok: true });

    // Allow asynchronous stop completion
    await Bun.sleep(50);
    expect(existsSync(hubJsonPath)).toBe(false);
  });

  test.skipIf(process.platform !== "win32")("restricts a reused token with an explicit Everyone ACE to the current Windows user", async () => {
    const homeDir = makeTempHome();
    const tokenPath = path.join(homeDir, "token");
    const token = randomBytes(32).toString("hex");
    writeFileSync(tokenPath, `${token}\n`, "utf8");
    const grant = Bun.spawnSync(["icacls", tokenPath, "/grant", "*S-1-1-0:(R)"]);
    expect(grant.exitCode).toBe(0);

    const hub = await startHubServer({ homeDir, port: 0 });
    activeHubs.push(hub);
    expect(hub.token).toBe(token);
    const check = Bun.spawnSync(
      ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command", `
        $acl = Get-Acl -LiteralPath $env:LIVE_PUSH_TEST_TOKEN
        $sid = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
        $rules = $acl.GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
        if (!$acl.AreAccessRulesProtected -or $rules.Count -ne 1 -or $rules[0].IdentityReference.Value -ne $sid) { exit 1 }
      `],
      { env: { ...process.env, LIVE_PUSH_TEST_TOKEN: tokenPath } },
    );
    expect(check.exitCode).toBe(0);
  });

  test("hub.log never records token or message bodies and rotates once to hub.log.1 at 1 MiB", async () => {
    const homeDir = makeTempHome();
    const hub = await startHubServer({ homeDir, port: 0 });
    activeHubs.push(hub);

    // Trigger logged events including failed auth carrying a token-like header and valid auth
    await fetch(`http://127.0.0.1:${hub.port}/sessions`, {
      headers: { Authorization: `Bearer ${hub.token}wrong` },
    });
    await fetch(`http://127.0.0.1:${hub.port}/sessions`, {
      headers: { Authorization: `Bearer ${hub.token}` },
    });

    const logPath = path.join(homeDir, "hub.log");
    expect(existsSync(logPath)).toBe(true);
    const initialLog = readFileSync(logPath, "utf8");
    expect(initialLog.length).toBeGreaterThan(0);
    expect(initialLog).not.toContain(hub.token);

    // Verify 1 MiB rotation & single backup overwrite on HubLogger
    const loggerHome = makeTempHome();
    const logger = new HubLogger(loggerHome, { secretToken: "super-secret-token-value" });
    const payload = "x".repeat(4000);
    for (let i = 0; i < 290; i++) {
      logger.info("tick", {
        i,
        payload,
        token: "super-secret-token-value",
        message: "PRIVATE_MESSAGE_BODY_DO_NOT_LOG",
      });
    }
    const loggerLogPath = path.join(loggerHome, "hub.log");
    const rotatedPath = path.join(loggerHome, "hub.log.1");
    expect(existsSync(rotatedPath)).toBe(true);
    expect(statSync(rotatedPath).size).toBeLessThanOrEqual(1024 * 1024);
    expect(statSync(loggerLogPath).size).toBeLessThanOrEqual(1024 * 1024);

    const firstRotatedSize = statSync(rotatedPath).size;
    // Rotate a second time and confirm hub.log.1 is overwritten (stays bounded, no hub.log.2)
    for (let i = 290; i < 600; i++) {
      logger.info("tick", { i, payload });
    }
    expect(existsSync(path.join(loggerHome, "hub.log.2"))).toBe(false);
    expect(statSync(rotatedPath).size).toBeGreaterThan(0);
    expect(statSync(rotatedPath).size).toBeLessThanOrEqual(1024 * 1024);
    expect(firstRotatedSize).toBeGreaterThan(0);

    const currentText = readFileSync(loggerLogPath, "utf8");
    const rotatedText = readFileSync(rotatedPath, "utf8");
    expect(currentText).not.toContain("super-secret-token-value");
    expect(currentText).not.toContain("PRIVATE_MESSAGE_BODY_DO_NOT_LOG");
    expect(rotatedText).not.toContain("super-secret-token-value");
    expect(rotatedText).not.toContain("PRIVATE_MESSAGE_BODY_DO_NOT_LOG");
  });

  test("an oversized registration cannot exceed the Hub diagnostic log cap", async () => {
    const homeDir = makeTempHome();
    const hub = await startHubServer({ homeDir, port: 0, maxLogBytes: 1024 });
    activeHubs.push(hub);
    const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/register`);
    await waitForWsOpen(ws);
    ws.send(JSON.stringify({ type: "auth", token: hub.token }));
    ws.send(JSON.stringify({
      type: "register",
      role: "omp-session",
      session_id: "s".repeat(2048),
    }));

    const logPath = path.join(homeDir, "hub.log");
    const deadline = Date.now() + 1000;
    while (!readFileSync(logPath, "utf8").includes("omp_session_registered")) {
      if (Date.now() >= deadline) throw new Error("registration was not logged");
      await Bun.sleep(10);
    }
    expect(statSync(logPath).size).toBeLessThanOrEqual(1024);
    ws.close();
  });

  test("silent WebSocket eviction follows its idle deadline, not the next ping", async () => {
    const hub = await startHubServer({ homeDir: makeTempHome(), port: 0, heartbeatPingMs: 3000, heartbeatTimeoutMs: 100 });
    activeHubs.push(hub);
    const silent = await openSilentRawWs(hub.port, hub.token);
    try {
      // Observe the actual TCP close: a fake clock cannot drive Bun's socket.
      const result = await Promise.race([
        once(silent, "close").then(() => true),
        Bun.sleep(1000).then(() => false),
      ]);
      expect(result).toBe(true);
    } finally {
      silent.destroy();
    }
  });

  test("a full Hub accepts a duplicate replacement without admitting another active session", async () => {
    const hub = await startHubServer({ homeDir: makeTempHome(), port: 0, maxConnections: 1 });
    activeHubs.push(hub);
    const url = `ws://127.0.0.1:${hub.port}/register`;
    const register = (ws: WebSocket, id: string, cwd: string) => {
      ws.send(JSON.stringify({ type: "auth", token: hub.token }));
      ws.send(JSON.stringify({ type: "register", role: "omp-session", session_id: id, cwd }));
    };
    const sessions = async (): Promise<Array<{ session_id: string; cwd: string }>> => {
      const res = await fetch(`http://127.0.0.1:${hub.port}/sessions`, {
        headers: { Authorization: `Bearer ${hub.token}` },
      });
      return (await res.json()).sessions;
    };
    const original = new WebSocket(url);
    await waitForWsOpen(original);
    register(original, "owned", "C:/original");
    const deadline = Date.now() + 1000;
    while (!(await sessions()).length) {
      if (Date.now() >= deadline) throw new Error("original session did not register");
      await Bun.sleep(10);
    }

    const distinct = new WebSocket(url);
    const distinctClosed = waitForWsClose(distinct);
    await waitForWsOpen(distinct);
    register(distinct, "different", "C:/different");
    expect(await distinctClosed).toEqual({ code: 4008, reason: "too_many_connections" });

    const originalClosed = waitForWsClose(original);
    const replacement = new WebSocket(url);
    await waitForWsOpen(replacement);
    register(replacement, "owned", "C:/new");
    expect(await originalClosed).toEqual({ code: 4000, reason: "preempted" });
    expect(await sessions()).toEqual([expect.objectContaining({ session_id: "owned", cwd: "c:/new" })]);
    replacement.close();
  });

  test.each(["malformed text", "binary JSON"])("WS /register rejects %s as the first auth frame", async (kind) => {
    const hub = await startHubServer({ homeDir: makeTempHome(), port: 0, authTimeoutMs: 100 });
    activeHubs.push(hub);
    const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/register`);
    await waitForWsOpen(ws);
    const closed = waitForWsClose(ws);
    const auth = JSON.stringify({ type: "auth", token: hub.token });
    ws.send(kind === "malformed text" ? "{not-json" : new TextEncoder().encode(auth));
    ws.send(auth);
    const result = await Promise.race([closed, Bun.sleep(500).then(() => null)]);
    expect(result?.code).toBe(4001);
  });

  test("WS /register supports dual auth (header & first-frame), closes unauthenticated sockets after timeout, and filters GET /sessions with Windows workspace normalization", async () => {
    const homeDir = makeTempHome();
    const hub = await startHubServer({ homeDir, port: 0, authTimeoutMs: 80 });
    activeHubs.push(hub);

    // 1. Unauthenticated socket that sends no auth frame is closed with 4001 after authTimeoutMs
    const unauthWs = new WebSocket(`ws://127.0.0.1:${hub.port}/register`);
    const unauthClosed = await waitForWsClose(unauthWs);
    expect(unauthClosed.code).toBe(4001);

    // 2. Wrong first-frame auth closes immediately with 4001
    const badWs = new WebSocket(`ws://127.0.0.1:${hub.port}/register`);
    await waitForWsOpen(badWs);
    badWs.send(JSON.stringify({ type: "auth", token: "wrong" }));
    const badClosed = await waitForWsClose(badWs);
    expect(badClosed.code).toBe(4001);

    // 3. Upgrade Authorization: Bearer header auth succeeds
    const wsHeader = new WebSocket(`ws://127.0.0.1:${hub.port}/register`, {
      headers: { Authorization: `Bearer ${hub.token}` },
    } as unknown as string[]);
    await waitForWsOpen(wsHeader);
    wsHeader.send(
      JSON.stringify({
        type: "register",
        role: "omp-session",
        session_id: "omp-header-1",
        cwd: "C:\\Users\\Alice\\Work\\repo-a\\",
        workspace_paths: ["file:///C:/Users/Alice/Work/repo-a/"],
        pid: 1111,
        title: "Repo A",
      }),
    );

    // 4. First-frame auth succeeds
    const wsFrame = new WebSocket(`ws://127.0.0.1:${hub.port}/register`);
    await waitForWsOpen(wsFrame);
    wsFrame.send(JSON.stringify({ type: "auth", token: hub.token }));
    wsFrame.send(
      JSON.stringify({
        type: "register",
        role: "omp-session",
        session_id: "omp-frame-2",
        cwd: "C:\\Users\\Alice\\Work\\repo-a\\packages\\sub",
        pid: 2222,
        title: "Sub Repo",
      }),
    );

    // 5. Third session in sibling directory (should NOT match prefix repo-a)
    const wsSibling = new WebSocket(`ws://127.0.0.1:${hub.port}/register`);
    await waitForWsOpen(wsSibling);
    wsSibling.send(JSON.stringify({ type: "auth", token: hub.token }));
    wsSibling.send(
      JSON.stringify({
        type: "register",
        role: "omp-session",
        session_id: "omp-sibling-3",
        cwd: "C:\\Users\\Alice\\Work\\repo-alpha",
        pid: 3333,
      }),
    );

    await Bun.sleep(40);

    // Query all sessions
    const allRes = await fetch(`http://127.0.0.1:${hub.port}/sessions`, {
      headers: { Authorization: `Bearer ${hub.token}` },
    });
    expect(allRes.status).toBe(200);
    const allBody = (await allRes.json()) as { sessions: Array<{ session_id: string }> };
    expect(allBody.sessions.map((s) => s.session_id).sort()).toEqual([
      "omp-frame-2",
      "omp-header-1",
      "omp-sibling-3",
    ]);

    // Query with file:/// lowercase drive URI + trailing slash -> matches exact and subdirectory, excludes sibling
    const wsQuery = encodeURIComponent("file:///c:/Users/Alice/Work/repo-a/");
    const filteredRes = await fetch(
      `http://127.0.0.1:${hub.port}/sessions?workspace=${wsQuery}&harness=omp`,
      { headers: { Authorization: `Bearer ${hub.token}` } },
    );
    expect(filteredRes.status).toBe(200);
    const filteredBody = (await filteredRes.json()) as {
      sessions: Array<{ session_id: string }>;
    };
    expect(filteredBody.sessions.map((s) => s.session_id).sort()).toEqual([
      "omp-frame-2",
      "omp-header-1",
    ]);

    // Query with harness=antigravity returns empty
    const agRes = await fetch(
      `http://127.0.0.1:${hub.port}/sessions?harness=antigravity`,
      { headers: { Authorization: `Bearer ${hub.token}` } },
    );
    expect(await agRes.json()).toEqual({ sessions: [] });

    wsHeader.close();
    wsFrame.close();
    wsSibling.close();
  });

  test("preempts duplicate WS connections, atomically handles session_update, caps connections, and evicts silent sockets via heartbeat", async () => {
    const homeDir = makeTempHome();
    const hub = await startHubServer({
      homeDir,
      port: 0,
      heartbeatPingMs: 30,
      heartbeatTimeoutMs: 110,
      maxConnections: 3,
    });
    activeHubs.push(hub);

    // 1. Preempt duplicate omp-session session_id
    const omp1 = new WebSocket(`ws://127.0.0.1:${hub.port}/register`);
    await waitForWsOpen(omp1);
    omp1.send(JSON.stringify({ type: "auth", token: hub.token }));
    omp1.send(
      JSON.stringify({
        type: "register",
        role: "omp-session",
        session_id: "dup-session",
        cwd: "C:\\work\\one",
      }),
    );
    await Bun.sleep(25);

    const omp1ClosedPromise = waitForWsClose(omp1);
    const omp2 = new WebSocket(`ws://127.0.0.1:${hub.port}/register`);
    await waitForWsOpen(omp2);
    omp2.send(JSON.stringify({ type: "auth", token: hub.token }));
    omp2.send(
      JSON.stringify({
        type: "register",
        role: "omp-session",
        session_id: "dup-session",
        cwd: "C:\\work\\two",
        workspace_paths: ["C:/prior-workspace"],
        pid: 1234,
      }),
    );
    const omp1Closed = await omp1ClosedPromise;
    expect(omp1Closed.code).toBe(4000);
    await Bun.sleep(25);

    // Only new session remains with updated cwd
    const afterDup = (await (
      await fetch(`http://127.0.0.1:${hub.port}/sessions`, {
        headers: { Authorization: `Bearer ${hub.token}` },
      })
    ).json()) as { sessions: Array<{ session_id: string; cwd: string; last_active_at: string }> };
    expect(afterDup.sessions).toHaveLength(1);
    expect(afterDup.sessions[0].cwd).toBe("c:/work/two");
    const initialActiveAt = afterDup.sessions[0].last_active_at;

    // A partial update can retain workspace metadata for the same conversation.
    omp2.send(JSON.stringify({ type: "session_update", session_id: "dup-session", title: "Prior Title" }));
    const getSummaries = async (): Promise<Array<{
      session_id: string; cwd: string; workspace_paths: string[]; title?: string; pid?: number; last_active_at: string;
    }>> => {
      const res = await fetch(`http://127.0.0.1:${hub.port}/sessions`, {
        headers: { Authorization: `Bearer ${hub.token}` },
      });
      return (await res.json()).sessions;
    };
    const readyDeadline = Date.now() + 1000;
    let partial = await getSummaries();
    while (partial[0]?.title !== "Prior Title") {
      if (Date.now() >= readyDeadline) throw new Error("partial session_update was not applied");
      partial = await getSummaries();
    }
    expect(partial[0].workspace_paths).toEqual(["c:/prior-workspace"]);

    // Replacing the Native Session ID must not inherit the prior conversation's metadata.
    omp2.send(JSON.stringify({ type: "session_update", session_id: "renamed-session" }));
    const switchDeadline = Date.now() + 1000;
    let switched = await getSummaries();
    while (switched[0]?.session_id !== "renamed-session") {
      if (Date.now() >= switchDeadline) throw new Error("session switch was not applied");
      switched = await getSummaries();
    }
    expect(switched).toHaveLength(1);
    expect(switched[0].cwd).toBe("");
    expect(switched[0].workspace_paths).toEqual([]);
    expect(switched[0].title).toBeUndefined();
    expect(switched[0].pid).toBe(1234);
    expect(switched[0].last_active_at >= initialActiveAt).toBe(true);

    // 3. Preempt duplicate antigravity-worker
    const ag1 = new WebSocket(`ws://127.0.0.1:${hub.port}/register`);
    await waitForWsOpen(ag1);
    ag1.send(JSON.stringify({ type: "auth", token: hub.token }));
    ag1.send(JSON.stringify({ type: "register", role: "antigravity-worker", pid: 101 }));
    await Bun.sleep(25);

    const ag1ClosedPromise = waitForWsClose(ag1);
    const ag2 = new WebSocket(`ws://127.0.0.1:${hub.port}/register`);
    await waitForWsOpen(ag2);
    ag2.send(JSON.stringify({ type: "auth", token: hub.token }));
    ag2.send(JSON.stringify({ type: "register", role: "antigravity-worker", pid: 102 }));
    const ag1Closed = await ag1ClosedPromise;
    expect(ag1Closed.code).toBe(4000);

    // 4. Connection cap (currently 2 active sockets: omp2 and ag2; maxConnections=3)
    const capThird = new WebSocket(`ws://127.0.0.1:${hub.port}/register`);
    await waitForWsOpen(capThird);
    capThird.send(JSON.stringify({ type: "auth", token: hub.token }));

    const capFourth = new WebSocket(`ws://127.0.0.1:${hub.port}/register`);
    const capFourthClosed = await waitForWsClose(capFourth);
    expect(capFourthClosed).toEqual({ code: 4008, reason: "too_many_connections" });
    capThird.close();
    await Bun.sleep(25);

    // 5. Heartbeat: silent raw WS dies after heartbeatTimeoutMs while healthy omp2 stays alive!
    const silentSocket = await openSilentRawWs(hub.port, hub.token);
    sendMaskedTextFrame(
      silentSocket,
      JSON.stringify({
        type: "register",
        role: "omp-session",
        session_id: "silent-dead-session",
        cwd: "C:\\work\\dead",
      }),
    );
    await Bun.sleep(30);

    // Confirm silent-dead-session is registered initially
    const beforeSweep = (await (
      await fetch(`http://127.0.0.1:${hub.port}/sessions`, {
        headers: { Authorization: `Bearer ${hub.token}` },
      })
    ).json()) as { sessions: Array<{ session_id: string }> };
    expect(beforeSweep.sessions.map((s) => s.session_id).sort()).toEqual([
      "renamed-session",
      "silent-dead-session",
    ]);

    // Wait past heartbeatTimeoutMs (110ms)
    await Bun.sleep(160);

    const afterSweep = (await (
      await fetch(`http://127.0.0.1:${hub.port}/sessions`, {
        headers: { Authorization: `Bearer ${hub.token}` },
      })
    ).json()) as { sessions: Array<{ session_id: string }> };
    // Healthy omp2 (which auto-replies pong) survived; silent socket was evicted
    expect(afterSweep.sessions.map((s) => s.session_id)).toEqual(["renamed-session"]);
    expect(omp2.readyState).toBe(WebSocket.OPEN);

    silentSocket.destroy();
    omp2.close();
    ag2.close();
  });

  test("POST /send validates inputs and images, routes 404/409/200/502/504, updates last_active_at, and never logs message bodies", async () => {
    const homeDir = makeTempHome();
    const assetDir = makeTempHome();
    const validPng = path.join(assetDir, "shot.PNG");
    const validWebp = path.join(assetDir, "crop.webp");
    const badExt = path.join(assetDir, "notes.txt");
    const tooBig = path.join(assetDir, "huge.png");
    const subDir = path.join(assetDir, "subdir");
    writeFileSync(validPng, Buffer.from([0x89, 0x50, 0x4e, 0x47]));
    writeFileSync(validWebp, Buffer.from("RIFFWEBP"));
    writeFileSync(badExt, "hello");
    writeFileSync(tooBig, Buffer.alloc(4 * 1024 * 1024 + 1));
    mkdirSync(subDir);

    const hub = await startHubServer({ homeDir, port: 0 });
    activeHubs.push(hub);

    const postSend = (rawBody: string | Record<string, unknown>) =>
      fetch(`http://127.0.0.1:${hub.port}/send`, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${hub.token}`,
          "content-type": "application/json",
        },
        body: typeof rawBody === "string" ? rawBody : JSON.stringify(rawBody),
      });

    // 400 validation errors
    const invalidCases: Array<[string | Record<string, unknown>, string]> = [
      ["{bad-json", "malformed json"],
      [{ session_id: "", message: "hi" }, "empty session_id"],
      [{ session_id: "s1", message: "   " }, "empty message"],
      [{ session_id: "s1", message: "hi", harness: "vscode" }, "invalid harness"],
      [{ session_id: "s1", message: "hi", deliver_as: "urgent" }, "invalid deliver_as"],
      [{ session_id: "s1", message: "hi", timeout_ms: 0 }, "zero timeout_ms"],
      [{ session_id: "s1", message: "hi", timeout_ms: 12.5 }, "float timeout_ms"],
      [{ session_id: "s1", message: "hi", images: "not-array" }, "non-array images"],
      [{ session_id: "s1", message: "hi", images: [path.join(assetDir, "missing.png")] }, "missing image"],
      [{ session_id: "s1", message: "hi", images: [subDir] }, "directory image"],
      [{ session_id: "s1", message: "hi", images: [badExt] }, "unsupported extension"],
      [{ session_id: "s1", message: "hi", images: [tooBig] }, ">4MiB image"],
    ];

    for (const [payload, label] of invalidCases) {
      const res = await postSend(payload);
      expect(res.status, label).toBe(400);
      const body = (await res.json()) as { ok: boolean; error: string };
      expect(body.ok).toBe(false);
      expect(body.error).toBe("invalid_request");
    }

    // 404 vs 409 when unknown session_id and antigravity-worker offline
    const missDefault = await postSend({ session_id: "missing-1", message: "hello" });
    expect(missDefault.status).toBe(404);
    expect(await missDefault.json()).toEqual({ ok: false, error: "session_not_found" });

    const missOmp = await postSend({ session_id: "missing-1", harness: "omp", message: "hello" });
    expect(missOmp.status).toBe(404);

    const offlineAg = await postSend({
      session_id: "missing-1",
      harness: "antigravity",
      message: "hello",
    });
    expect(offlineAg.status).toBe(409);
    expect(await offlineAg.json()).toEqual({ ok: false, error: "harness_worker_offline" });

    // Connect an omp-session WS
    const ompWs = new WebSocket(`ws://127.0.0.1:${hub.port}/register`);
    await waitForWsOpen(ompWs);
    ompWs.send(JSON.stringify({ type: "auth", token: hub.token }));
    ompWs.send(
      JSON.stringify({
        type: "register",
        role: "omp-session",
        session_id: "omp-send-1",
        cwd: "C:\\work\\app",
      }),
    );
    await Bun.sleep(25);

    const beforeRes = (await (
      await fetch(`http://127.0.0.1:${hub.port}/sessions`, {
        headers: { Authorization: `Bearer ${hub.token}` },
      })
    ).json()) as { sessions: Array<{ last_active_at: string }> };
    const initialActiveAt = beforeRes.sessions[0].last_active_at;
    await Bun.sleep(15);

    // Handle incoming WS send messages dynamically
    let nextMode: "ok" | "fail" | "timeout" | "disconnect" = "ok";
    const receivedFrames: Array<Record<string, unknown>> = [];
    ompWs.addEventListener("message", (ev) => {
      const msg = JSON.parse(String(ev.data)) as Record<string, unknown>;
      if (msg.type === "send") {
        receivedFrames.push(msg);
        if (nextMode === "ok") {
          ompWs.send(
            JSON.stringify({
              type: "ack",
              request_id: msg.request_id,
              ok: true,
              delivery: "prompt",
            }),
          );
        } else if (nextMode === "fail") {
          ompWs.send(
            JSON.stringify({
              type: "ack",
              request_id: msg.request_id,
              ok: false,
              error: `session busy rejected ${String(msg.message)}`,
            }),
          );
        } else if (nextMode === "disconnect") {
          ompWs.close(1000, "bye");
        }
      }
    });

    // 200 successful delivery with images
    const secretMessage = "SECRET_WAKE_PAYLOAD_98765";
    const okRes = await postSend({
      session_id: "omp-send-1",
      message: secretMessage,
      title: "Clarify",
      images: [path.relative(process.cwd(), validPng), validWebp],
      deliver_as: "auto",
      timeout_ms: 2000,
    });
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as Record<string, unknown>;
    expect(okBody.ok).toBe(true);
    expect(okBody.harness).toBe("omp");
    expect(okBody.session_id).toBe("omp-send-1");
    expect(okBody.delivery).toBe("prompt");
    expect(typeof okBody.request_id).toBe("string");

    expect(receivedFrames).toHaveLength(1);
    expect(receivedFrames[0].message).toBe(secretMessage);
    expect(receivedFrames[0].images).toEqual([validPng, validWebp]);
    expect(receivedFrames[0].deliver_as).toBe("auto");

    // Verify last_active_at updated
    const afterRes = (await (
      await fetch(`http://127.0.0.1:${hub.port}/sessions`, {
        headers: { Authorization: `Bearer ${hub.token}` },
      })
    ).json()) as { sessions: Array<{ last_active_at: string }> };
    expect(afterRes.sessions[0].last_active_at > initialActiveAt).toBe(true);

    // Verify secret message body was NEVER written to hub.log
    const logText = readFileSync(path.join(homeDir, "hub.log"), "utf8");
    expect(logText).not.toContain(secretMessage);

    // 502 worker ack failure
    nextMode = "fail";
    const failRes = await postSend({ session_id: "omp-send-1", message: secretMessage });
    expect(failRes.status).toBe(502);
    const failBody = (await failRes.json()) as { ok: boolean; error: string; detail: string };
    expect(failBody.ok).toBe(false);
    expect(failBody.error).toBe("delivery_failed");
    expect(failBody.detail).toContain("session busy rejected");
    expect(readFileSync(path.join(homeDir, "hub.log"), "utf8")).not.toContain(secretMessage);

    // 504 timeout
    nextMode = "timeout";
    const timeoutRes = await postSend({
      session_id: "omp-send-1",
      message: "try timeout",
      timeout_ms: 60,
    });
    expect(timeoutRes.status).toBe(504);
    expect(await timeoutRes.json()).toEqual({ ok: false, error: "timeout" });

    // 502 disconnect while pending
    nextMode = "disconnect";
    const dcRes = await postSend({
      session_id: "omp-send-1",
      message: "try dc",
      timeout_ms: 1000,
    });
    expect(dcRes.status).toBe(502);
    const dcBody = (await dcRes.json()) as { ok: boolean; error: string };
    expect(dcBody.error).toBe("delivery_failed");
  });

  test("Wake Request timeout exceeds Bun's default 10-second request idle limit", async () => {
    const homeDir = makeTempHome();
    const hub = await startHubServer({ homeDir, port: 0 });
    activeHubs.push(hub);
    const ws = new WebSocket(`ws://127.0.0.1:${hub.port}/register`);
    await waitForWsOpen(ws);
    ws.send(JSON.stringify({ type: "auth", token: hub.token }));
    ws.send(JSON.stringify({ type: "register", role: "omp-session", session_id: "slow-session" }));

    const baseUrl = `http://127.0.0.1:${hub.port}`;
    // Exercise Bun's actual HTTP idle timeout; the JavaScript fake clock cannot advance it.
    const headers = { Authorization: `Bearer ${hub.token}`, "content-type": "application/json" };
    const deadline = Date.now() + 1000;
    while (!(await (await fetch(`${baseUrl}/sessions`, { headers })).json()).sessions.length) {
      if (Date.now() >= deadline) throw new Error("slow-session did not register");
      await Bun.sleep(10);
    }
    const res = await fetch(`${baseUrl}/send`, {
      method: "POST",
      headers,
      body: JSON.stringify({ session_id: "slow-session", message: "slow Wake Request", timeout_ms: 10_500 }),
      signal: AbortSignal.timeout(13_000),
    });
    expect(res.status).toBe(504);
    expect(await res.json()).toEqual({ ok: false, error: "timeout" });
    ws.close();
  }, 15_000);

  test("exposes clean extension hooks for downstream Antigravity announce and routing", async () => {
    const homeDir = makeTempHome();
    const extraSessions = [
      {
        harness: "antigravity" as const,
        session_id: "ag-conv-1",
        cwd: "C:\\work\\ag",
        workspace_paths: ["c:/work/ag"],
        last_active_at: new Date().toISOString(),
      },
    ];
    const observedWorkerMessages: Array<Record<string, unknown>> = [];

    const hub = await startHubServer({
      homeDir,
      port: 0,
      hooks: {
        getExtraSessions: () => extraSessions,
        onHttpRequest: async (req, url) => {
          if (req.method === "POST" && url.pathname === "/internal/announce") {
            return new Response(JSON.stringify({ ok: true, status: "pending" }), {
              status: 202,
              headers: { "content-type": "application/json" },
            });
          }
          return null;
        },
        onWorkerMessage: (_role, msg) => {
          observedWorkerMessages.push(msg);
        },
        routeSend: async (payload, ctx) => {
          if (payload.session_id === "ag-conv-1") {
            const worker = ctx.getAntigravityWorker();
            if (!worker) {
              return new Response(JSON.stringify({ ok: false, error: "harness_worker_offline" }), {
                status: 409,
                headers: { "content-type": "application/json" },
              });
            }
            return new Response(
              JSON.stringify({
                ok: true,
                request_id: "ext-1",
                harness: "antigravity",
                session_id: payload.session_id,
                delivery: "agentapi",
              }),
              { status: 200, headers: { "content-type": "application/json" } },
            );
          }
          return null;
        },
      },
    });
    activeHubs.push(hub);

    const sessionsRes = await fetch(`http://127.0.0.1:${hub.port}/sessions?harness=antigravity`, {
      headers: { Authorization: `Bearer ${hub.token}` },
    });
    expect(sessionsRes.status).toBe(200);
    expect(await sessionsRes.json()).toEqual({ sessions: extraSessions });

    const announceRes = await fetch(`http://127.0.0.1:${hub.port}/internal/announce`, {
      method: "POST",
      headers: { Authorization: `Bearer ${hub.token}`, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "ag-conv-1" }),
    });
    expect(announceRes.status).toBe(202);

    const sendOffline = await fetch(`http://127.0.0.1:${hub.port}/send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${hub.token}`, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "ag-conv-1", message: "wake" }),
    });
    expect(sendOffline.status).toBe(409);

    const agWs = new WebSocket(`ws://127.0.0.1:${hub.port}/register`);
    await waitForWsOpen(agWs);
    agWs.send(JSON.stringify({ type: "auth", token: hub.token }));
    agWs.send(JSON.stringify({ type: "register", role: "antigravity-worker", pid: 444 }));
    agWs.send(JSON.stringify({ type: "metadata_result", request_id: "m1", ok: true }));
    await Bun.sleep(30);

    expect(observedWorkerMessages).toHaveLength(1);
    expect(observedWorkerMessages[0].type).toBe("metadata_result");

    const sendOnline = await fetch(`http://127.0.0.1:${hub.port}/send`, {
      method: "POST",
      headers: { Authorization: `Bearer ${hub.token}`, "content-type": "application/json" },
      body: JSON.stringify({ session_id: "ag-conv-1", message: "wake" }),
    });
    expect(sendOnline.status).toBe(200);
    expect(await sendOnline.json()).toEqual({
      ok: true,
      request_id: "ext-1",
      harness: "antigravity",
      session_id: "ag-conv-1",
      delivery: "agentapi",
    });

    agWs.close();
  });
});
