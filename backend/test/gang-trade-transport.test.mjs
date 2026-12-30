import { test, before } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import https from "node:https";
import net from "node:net";
import tls from "node:tls";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { ApiClient } from "../src/api-client.js";
import { createTradePool, requestUrl } from "../src/net-client.js";

// Use a throwaway loopback certificate. No production trust settings or game credentials.
let key, cert;
before(() => {
  const cwd = mkdtempSync(join(tmpdir(), "tiantai-gang-trade-"));
  const options = { cwd, windowsHide: true, stdio: "pipe" };
  try {
    let openssl = process.env.OPENSSL_BINARY || "openssl";
    if (process.platform === "win32" && !process.env.OPENSSL_BINARY) {
      try { execFileSync(openssl, ["version"], options); }
      catch {
        const git = execFileSync("git", ["--exec-path"], options).toString().trim();
        openssl = resolve(git, "../../../usr/bin/openssl.exe");
      }
    }
    execFileSync(openssl, ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1",
      "-nodes", "-days", "1", "-keyout", "key.pem", "-out", "cert.pem",
      "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"], options);
    key = readFileSync(join(cwd, "key.pem"));
    cert = readFileSync(join(cwd, "cert.pem"));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
});

async function listen(t, server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.closeAllConnections(); server.close(); });
  return server.address().port;
}

async function fixture(t) {
  const seen = [];
  const server = https.createServer({ key, cert }, (req, res) => {
    seen.push({ socket: req.socket, path: req.url, method: req.method });
    req.resume();
    if (req.url === "/lost") return req.socket.destroy();
    if (req.url === "/failed") res.statusCode = 503;
    res.end(JSON.stringify({ success: res.statusCode === 200 }));
  });
  const port = await listen(t, server);
  const apiBase = "https://127.0.0.1:" + port;
  // Add just the local CA to the test transport. Keep hostname and chain validation active.
  const connect = tls.connect;
  t.mock.method(tls, "connect", options => connect({ ca: cert, ...options }));
  const account = (network = {}) => new ApiClient({
    apiBase, network, signer: { async signHeaders() { return {}; } },
    store: { get: () => ({}) }, logger: { debug() {}, warn() {} },
  });
  const pool = () => {
    const handle = createTradePool();
    t.after(() => handle.close());
    return handle;
  };
  return { seen, account, pool, port, apiBase };
}

test("each trade side reuses its own warm HTTPS socket, separate from normal reads and writes", async t => {
  const { account, seen, pool } = await fixture(t);
  const a = account(), b = account(), seller = pool(), buyer = pool();
  await a.get("/stock", {}, { tradePool: seller });
  await b.get("/balance", {}, { tradePool: buyer });
  await a.get("/other", {}, { readPool: "normal" });
  await a.post("/ordinary");
  await a.post("/list", {}, { tradePool: seller });
  await b.post("/buy", {}, { tradePool: buyer });
  const sockets = seen.map(r => r.socket);
  assert.equal(new Set(sockets).size, 4);
  assert.equal(sockets[0], sockets[4]);
  assert.equal(sockets[1], sockets[5]);
  const closed = once(sockets[0], "close");
  seller.close();
  await closed;
  await assert.rejects(a.post("/closed", {}, { tradePool: seller }), /已关闭/);
  await a.get("/fresh", {}, { tradePool: pool() });
  assert.notEqual(seen.at(-1).socket, sockets[0]);
  assert.deepEqual(seen.map(r => r.path), ["/stock", "/balance", "/other", "/ordinary", "/list", "/buy", "/fresh"]);
});

test("a pool cannot switch accounts, bound IP, proxy, destination or protocol", async t => {
  const { account, seen, pool, apiBase } = await fixture(t);
  const a = account(), options = { tradePool: pool() };
  await a.get("/check", {}, options);
  await assert.rejects(account().post("/buy", {}, options), /已变化/);
  await assert.rejects(a.post("/buy", {}, { ...options, headers: { host: "localhost" } }), /目标地址/);
  await assert.rejects(a.post("/buy", {}, { ...options, headers: { Authorization: "different" } }), /已变化/);
  a.setNetwork({ bindIp: "127.0.0.1" });
  await assert.rejects(a.post("/buy", {}, options), /已变化/);
  a.setNetwork({ proxy: "socks5://127.0.0.1:1" });
  await assert.rejects(a.post("/buy", {}, options), /已变化/);
  a.setNetwork({});
  a.apiBase = apiBase.replace("127.0.0.1", "localhost");
  await assert.rejects(a.post("/buy", {}, options), /已变化/);
  a.apiBase = apiBase.replace("https:", "http:");
  await assert.rejects(a.post("/buy", {}, options), /HTTPS/);
  assert.equal(seen.length, 1);
});

test("a changed route while signing stops the write before sending it", async t => {
  const { account, pool, seen } = await fixture(t);
  const client = account(), options = { tradePool: pool() };
  await client.get("/check", {}, options);
  client.signer.signHeaders = async () => {
    client.setNetwork({ bindIp: "127.0.0.1" });
    return {};
  };
  const marks = [];
  await assert.rejects(client.post("/buy", {}, { ...options, onTradeSend: () => marks.push("sent") }), /已变化/);
  assert.deepEqual(marks, []);
  assert.equal(seen.length, 1);
});

test("the dispatch timestamp hook runs after signing and only for the opted-in trade", async t => {
  const { account, pool, seen } = await fixture(t);
  const client = account(), calls = [];
  client.signer.signHeaders = async () => { calls.push("signed"); return {}; };
  const onTradeSend = () => calls.push("sent:" + seen.length);
  await client.post("/ordinary", {}, { onTradeSend });
  await client.post("/buy", {}, { tradePool: pool(), onTradeSend });
  assert.deepEqual(calls, ["signed", "signed", "sent:1"]);
});

test("closing a pool during its TLS handshake prevents a late write", async t => {
  const { account, pool, seen } = await fixture(t);
  const handle = pool();
  const connect = tls.connect;
  t.mock.method(tls, "connect", options => {
    const socket = connect(options);
    handle.close();
    return socket;
  });
  await assert.rejects(account().post("/buy", {}, { tradePool: handle }), /已关闭/);
  assert.equal(seen.length, 0);
});

test("authenticated CONNECT keeps a private TLS tunnel, and changed credentials cannot reuse it", async t => {
  const { account, seen, pool, port } = await fixture(t);
  const proxy = http.createServer();
  let tunnels = 0;
  proxy.on("connect", (req, socket) => {
    assert.equal(req.url, "127.0.0.1:" + port);
    assert.equal(req.headers["proxy-authorization"], "Basic " + Buffer.from("local:test").toString("base64"));
    tunnels++;
    const upstream = net.connect(port, "127.0.0.1", () => {
      socket.write("HTTP/1.1 200 Connection Established\r\n\r\n");
      upstream.pipe(socket).pipe(upstream);
    });
    t.after(() => { upstream.destroy(); socket.destroy(); });
  });
  const address = "http://local:test@127.0.0.1:" + await listen(t, proxy);
  const client = account({ proxy: address }), options = { tradePool: pool() };
  await client.get("/check", {}, options);
  await client.post("/buy", {}, options);
  assert.equal(tunnels, 1);
  assert.equal(seen[0].socket, seen[1].socket);
  client.setNetwork({ proxy: address.replace(":test@", ":different@") });
  await assert.rejects(client.post("/buy", {}, options), /已变化/);
  assert.equal(seen.length, 2);
});

test("TLS failures do not downgrade or send the trade", async t => {
  const { apiBase, pool, seen } = await fixture(t);
  await assert.rejects(requestUrl(apiBase + "/check", { tradePool: pool(), tradeAccount: {}, ca: [] }),
    err => err.code === "DEPTH_ZERO_SELF_SIGNED_CERT");
  assert.equal(seen.length, 0);
});

test("a trade write is attempted only once on disconnect or server failure", async t => {
  const { account, pool, seen } = await fixture(t);
  const client = account();
  for (const path of ["/lost", "/failed"]) {
    const tradePool = pool();
    await client.get("/check", {}, { tradePool });
    await assert.rejects(client.post(path, {}, { tradePool, retries: 2, retryDelayMs: 1 }));
    assert.equal(seen.filter(r => r.path === path).length, 1);
    assert.equal(seen.at(-2).socket, seen.at(-1).socket);
  }
});

test("ordinary read pools and configured retries keep their existing behavior", async t => {
  const { account, seen } = await fixture(t);
  const client = account(), readPool = "ordinary-account";
  await client.get("/one", {}, { readPool });
  await client.get("/two", {}, { readPool });
  assert.equal(seen[0].socket, seen[1].socket);
  await assert.rejects(client.post("/failed", {}, { readPool, retries: 1, retryDelayMs: 1 }));
  assert.deepEqual(seen.map(r => r.path), ["/one", "/two", "/failed", "/failed"]);
  assert.equal(new Set(seen.map(r => r.socket)).size, 3);
});
