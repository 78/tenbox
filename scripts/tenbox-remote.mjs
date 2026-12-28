#!/usr/bin/env node
/**
 * Zero-dependency CLI for remote host execution and SSH-over-WSS via tenbox-cloud.
 *
 * Works in two modes without exposing any public SSH port:
 *   1. From any laptop (over https://my.tenbox.ai with your TenBox session token):
 *        export TENBOX_TOKEN="<your-session-token>"
 *        ./scripts/tenbox-remote.mjs ls
 *        ./scripts/tenbox-remote.mjs exec <host_id> "journalctl -u tenboxd -b -1 -n 100"
 *        ./scripts/tenbox-remote.mjs ssh <host_id> <user>
 *        ssh -o ProxyCommand="./scripts/tenbox-remote.mjs ssh-proxy <host_id>" <user>@<host_id>
 *
 *   2. Directly on root@tenbox-cloud (auto-uses http://127.0.0.1:18080 + ADMIN_API_TOKEN
 *      from /data/tenbox-cloud/api/.env; accepts host_id, display_name, or hostname):
 *        tenbox-host-exec quarkpi-台北 "journalctl -u tenboxd -n 100"
 *        tenbox-host-ssh quarkpi-台北 quark
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { fileURLToPath } from "node:url";

const DEFAULT_CLOUD_URL = "https://my.tenbox.ai";
const LOCAL_ENV_PATH = "/data/tenbox-cloud/api/.env";

function loadConfig() {
  let baseUrl = process.env.TENBOX_CLOUD_URL || "";
  let token = process.env.TENBOX_TOKEN || "";
  let isAdmin = false;

  if (!token && fs.existsSync(LOCAL_ENV_PATH)) {
    try {
      const envText = fs.readFileSync(LOCAL_ENV_PATH, "utf8");
      const m = /^ADMIN_API_TOKEN=(.+)$/m.exec(envText);
      if (m?.[1]?.trim()) {
        token = m[1].trim().replace(/^['"]|['"]$/g, "");
        if (!baseUrl) baseUrl = "http://127.0.0.1:18080";
        isAdmin = true;
      }
    } catch {
      // Ignore permission errors when run as non-root.
    }
  }

  if (!baseUrl) baseUrl = DEFAULT_CLOUD_URL;
  baseUrl = baseUrl.replace(/\/+$/, "");
  return { baseUrl, token, isAdmin };
}

function usage() {
  process.stderr.write(
    [
      "Usage:",
      "  tenbox-remote.mjs ls",
      "  tenbox-remote.mjs exec <host> [--timeout <ms>] [--cwd <dir>] <command>",
      "  tenbox-remote.mjs ssh-proxy <host>",
      "  tenbox-remote.mjs ssh <host> [user] [-- <extra ssh args...>]",
      "",
      "Env:",
      "  TENBOX_CLOUD_URL   Default: https://my.tenbox.ai (or http://127.0.0.1:18080 on tenbox-cloud)",
      "  TENBOX_TOKEN       Bearer session token (auto-read ADMIN_API_TOKEN on tenbox-cloud)",
      "",
    ].join("\n"),
  );
}

async function cmdList(cfg) {
  const path = cfg.isAdmin ? "/api/admin/hosts" : "/api/hosts";
  const res = await fetch(`${cfg.baseUrl}${path}`, {
    headers: { Authorization: `Bearer ${cfg.token}` },
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    process.stderr.write(`Error (${res.status}): ${data.error || res.statusText}\n`);
    process.exit(1);
  }
  const hosts = Array.isArray(data.hosts) ? data.hosts : [];
  for (const h of hosts) {
    const status = h.online ? "ONLINE " : "offline";
    const name = h.display_name || h.hostname || "-";
    const ver = h.daemon_version || h.last_hello?.daemon_version || "-";
    const seen = h.last_seen_at || "-";
    process.stdout.write(`${status}  ${h.host_id}  ${name}  v${ver}  last_seen=${seen}\n`);
  }
}

async function cmdExec(cfg, args) {
  if (args.length < 2) {
    usage();
    process.exit(2);
  }
  const host = args[0];
  let timeoutMs = 30000;
  let cwd = "";
  const rest = [];
  for (let i = 1; i < args.length; i++) {
    if (args[i] === "--timeout" && i + 1 < args.length) {
      timeoutMs = Number(args[++i]);
    } else if (args[i] === "--cwd" && i + 1 < args.length) {
      cwd = args[++i];
    } else {
      rest.push(args[i]);
    }
  }
  const command = rest.join(" ");
  if (!command) {
    usage();
    process.exit(2);
  }

  const body = { command, timeout_ms: timeoutMs };
  if (cwd) body.cwd = cwd;

  const res = await fetch(
    `${cfg.baseUrl}/api/hosts/${encodeURIComponent(host)}/exec`,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${cfg.token}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify(body),
    },
  );
  const envelope = await res.json().catch(() => ({}));
  if (!res.ok) {
    process.stderr.write(`HTTP ${res.status}: ${envelope.error || res.statusText}\n`);
    process.exit(1);
  }
  const outer = envelope.payload ?? envelope;
  if (outer.ok === false) {
    process.stderr.write(`Error (${outer.error_code || "exec_failed"}): ${outer.error || "unknown error"}\n`);
    process.exit(1);
  }
  const result = outer.payload ?? outer;
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.truncated) {
    process.stderr.write("\n[tenbox-remote] output was truncated\n");
  }
  if (result.timed_out) {
    process.stderr.write("\n[tenbox-remote] command timed out\n");
    process.exit(124);
  }
  process.exit(typeof result.exit_code === "number" ? (result.exit_code & 0xff) : 0);
}

function buildMaskedWsFrame(opcode, payload) {
  const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(payload);
  const len = buf.length;
  let hdrLen = 2 + 4;
  if (len >= 126 && len <= 0xffff) hdrLen += 2;
  else if (len > 0xffff) hdrLen += 8;

  const frame = Buffer.allocUnsafe(hdrLen + len);
  frame[0] = 0x80 | (opcode & 0x0f);
  let off = 2;
  if (len < 126) {
    frame[1] = 0x80 | len;
  } else if (len <= 0xffff) {
    frame[1] = 0x80 | 126;
    frame.writeUInt16BE(len, 2);
    off = 4;
  } else {
    frame[1] = 0x80 | 127;
    frame.writeBigUInt64BE(BigInt(len), 2);
    off = 10;
  }
  const mask = crypto.randomBytes(4);
  mask.copy(frame, off);
  off += 4;
  for (let i = 0; i < len; i++) {
    frame[off + i] = buf[i] ^ mask[i & 3];
  }
  return frame;
}

function cmdSshProxy(cfg, args) {
  const host = args[0];
  if (!host) {
    usage();
    process.exit(2);
  }

  const target = new URL(`${cfg.baseUrl}/api/hosts/${encodeURIComponent(host)}/ssh`);
  const isTls = target.protocol === "https:" || target.protocol === "wss:";
  const mod = isTls ? https : http;
  const wsKey = crypto.randomBytes(16).toString("base64");

  const req = mod.request({
    hostname: target.hostname,
    port: target.port || (isTls ? 443 : 80),
    path: `${target.pathname}${target.search}`,
    method: "GET",
    headers: {
      Host: target.host,
      Connection: "Upgrade",
      Upgrade: "websocket",
      "Sec-WebSocket-Version": "13",
      "Sec-WebSocket-Key": wsKey,
      Authorization: `Bearer ${cfg.token}`,
    },
  });

  req.on("response", (res) => {
    let body = "";
    res.on("data", (c) => { body += c.toString(); });
    res.on("end", () => {
      process.stderr.write(`SSH tunnel HTTP ${res.statusCode}: ${body || res.statusMessage}\n`);
      process.exit(1);
    });
  });

  req.on("error", (err) => {
    process.stderr.write(`SSH tunnel connect error: ${err.message}\n`);
    process.exit(1);
  });

  req.on("upgrade", (_res, socket, head) => {
    socket.setNoDelay(true);
    let rxBuf = head && head.length > 0 ? Buffer.from(head) : Buffer.alloc(0);
    let closed = false;

    const shutdown = (code = 0, reason = "") => {
      if (closed) return;
      closed = true;
      if (reason && code !== 0) {
        process.stderr.write(`SSH tunnel closed: ${reason}\n`);
      }
      try { socket.end(); } catch {}
      process.exit(code);
    };

    const processRx = () => {
      let offset = 0;
      while (rxBuf.length - offset >= 2) {
        const b0 = rxBuf[offset];
        const b1 = rxBuf[offset + 1];
        const opcode = b0 & 0x0f;
        const masked = (b1 & 0x80) !== 0;
        let len = b1 & 0x7f;
        let hdrLen = 2;
        if (len === 126) {
          if (rxBuf.length - offset < hdrLen + 2) break;
          len = rxBuf.readUInt16BE(offset + 2);
          hdrLen += 2;
        } else if (len === 127) {
          if (rxBuf.length - offset < hdrLen + 8) break;
          len = Number(rxBuf.readBigUInt64BE(offset + 2));
          hdrLen += 8;
        }
        if (masked) hdrLen += 4;
        if (rxBuf.length - offset < hdrLen + len) break;

        let payload = rxBuf.subarray(offset + hdrLen, offset + hdrLen + len);
        if (masked) {
          const mask = rxBuf.subarray(offset + hdrLen - 4, offset + hdrLen);
          const unmasked = Buffer.allocUnsafe(len);
          for (let i = 0; i < len; i++) unmasked[i] = payload[i] ^ mask[i & 3];
          payload = unmasked;
        }
        offset += hdrLen + len;

        if (opcode === 0x8) {
          let closeCode = 1000;
          let closeReason = "";
          if (payload.length >= 2) {
            closeCode = payload.readUInt16BE(0);
            closeReason = payload.subarray(2).toString("utf8");
          }
          shutdown(closeCode === 1000 ? 0 : 1, closeReason);
          return;
        }
        if (opcode === 0x9) {
          socket.write(buildMaskedWsFrame(0xA, payload));
          continue;
        }
        if (opcode === 0xA) {
          continue;
        }
        if (opcode === 0x2 || opcode === 0x1 || opcode === 0x0) {
          if (payload.length > 0) {
            process.stdout.write(payload);
          }
        }
      }
      if (offset > 0) {
        rxBuf = rxBuf.subarray(offset);
      }
    };

    if (rxBuf.length > 0) processRx();

    socket.on("data", (chunk) => {
      rxBuf = rxBuf.length > 0 ? Buffer.concat([rxBuf, chunk]) : chunk;
      processRx();
    });
    socket.on("end", () => shutdown(0));
    socket.on("close", () => shutdown(0));
    socket.on("error", (err) => shutdown(1, err.message));

    process.stdin.on("data", (chunk) => {
      if (closed || chunk.length === 0) return;
      socket.write(buildMaskedWsFrame(0x2, chunk));
    });
    process.stdin.on("end", () => {
      if (closed) return;
      try { socket.write(buildMaskedWsFrame(0x8, Buffer.alloc(0))); } catch {}
      shutdown(0);
    });
    process.stdin.resume();
  });

  req.end();
}

function cmdSsh(args) {
  if (args.length < 1) {
    usage();
    process.exit(2);
  }
  const host = args[0];
  let user = "root";
  let extra = [];
  const dashIdx = args.indexOf("--");
  if (dashIdx >= 0) {
    if (dashIdx >= 2) user = args[1];
    extra = args.slice(dashIdx + 1);
  } else if (args.length >= 2) {
    user = args[1];
    extra = args.slice(2);
  }

  const selfPath = fileURLToPath(import.meta.url);
  const proxyCmd = `${JSON.stringify(process.execPath)} ${JSON.stringify(selfPath)} ssh-proxy ${JSON.stringify(host)}`;
  const sshArgs = [
    "-o", `ProxyCommand=${proxyCmd}`,
    "-o", "StrictHostKeyChecking=accept-new",
    "-o", `HostKeyAlias=tenbox-${host}`,
    ...extra,
    `${user}@${host}`,
  ];
  const child = spawn("ssh", sshArgs, { stdio: "inherit" });
  child.on("exit", (code, sig) => {
    if (sig) process.kill(process.pid, sig);
    process.exit(code ?? 1);
  });
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0];
  if (!cmd || cmd === "-h" || cmd === "--help") {
    usage();
    process.exit(0);
  }
  const cfg = loadConfig();
  if (!cfg.token && cmd !== "ssh") {
    process.stderr.write("Missing TENBOX_TOKEN (or run as root on tenbox-cloud)\n");
    process.exit(2);
  }
  if (cmd === "ls" || cmd === "list") {
    await cmdList(cfg);
  } else if (cmd === "exec") {
    await cmdExec(cfg, args.slice(1));
  } else if (cmd === "ssh-proxy") {
    cmdSshProxy(cfg, args.slice(1));
  } else if (cmd === "ssh") {
    cmdSsh(args.slice(1));
  } else {
    usage();
    process.exit(2);
  }
}

main().catch((err) => {
  process.stderr.write(`${err?.stack || err}\n`);
  process.exit(1);
});
