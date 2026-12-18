#!/usr/bin/env node

// packages/mcp/src/relay/main.ts
import { appendFileSync, existsSync } from "node:fs";
import { homedir } from "node:os";
import { join as join4 } from "node:path";

// packages/plugin/hooks/lib/access-headers.ts
import { spawnSync } from "node:child_process";
var CLIENT_ID = /^[A-Za-z0-9._-]{1,256}\.access$/;
var SERVICE = /^[A-Za-z0-9._-]{1,128}$/;
var LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);
var ID_HEADER = "cf-access-client-id";
var SECRET_HEADER = "cf-access-client-secret";
var REDIRECTS = new Set([301, 302, 303, 307, 308]);
var CREDENTIAL_HEADERS = [
  "authorization",
  "cookie",
  "proxy-authorization",
  ID_HEADER,
  SECRET_HEADER
];
var RETRY_AFTER_MS = 60000;
var MAX_REDIRECTS = 5;
var KEYCHAIN_TIMEOUT_MS = 1e4;

class KeychainReadError extends Error {
  kind;
  constructor(kind, service) {
    super(kind === "timed-out" ? `the Keychain read for the service ${service} timed out or was killed` : `no Keychain entry for the service ${service}`);
    this.kind = kind;
  }
}
function readKeychainSecret(service, timeoutMs = KEYCHAIN_TIMEOUT_MS, bin = "security") {
  const r = spawnSync(bin, ["find-generic-password", "-s", service, "-w"], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    timeout: timeoutMs
  });
  const code = r.error?.code;
  if (r.signal !== null || code === "ETIMEDOUT")
    throw new KeychainReadError("timed-out", service);
  if (r.status !== 0)
    throw new KeychainReadError("missing", service);
  return r.stdout.trim();
}
function accessTokenFrom(env, readSecret) {
  const clientId = env.CW_ACCESS_CLIENT_ID?.trim() ?? "";
  const service = env.CW_ACCESS_SECRET_SERVICE?.trim() ?? "";
  if (!clientId && !service)
    return null;
  if (!clientId)
    return { error: "CW_ACCESS_SECRET_SERVICE is set without CW_ACCESS_CLIENT_ID" };
  if (!service)
    return { error: "CW_ACCESS_CLIENT_ID is set without CW_ACCESS_SECRET_SERVICE" };
  if (!CLIENT_ID.test(clientId))
    return { error: "CW_ACCESS_CLIENT_ID is not an Access client id" };
  if (!SERVICE.test(service)) {
    return { error: "CW_ACCESS_SECRET_SERVICE must name a Keychain service" };
  }
  let clientSecret;
  try {
    clientSecret = readSecret(service).trim();
  } catch (e) {
    if (e instanceof KeychainReadError && e.kind === "timed-out") {
      return { error: `the Keychain service ${service} timed out` };
    }
    return { error: `the Keychain service ${service} could not be read` };
  }
  if (!clientSecret)
    return { error: `the Keychain service ${service} holds an empty value` };
  return { clientId, clientSecret };
}
function originOf(url) {
  try {
    return new URL(url);
  } catch {
    return null;
  }
}
function safeOrigin(u) {
  return u.protocol === "https:" || u.protocol === "http:" && LOOPBACK.has(u.hostname);
}
function redirected(init, status) {
  const method = (init.method ?? "GET").toUpperCase();
  if (status === 303 || (status === 301 || status === 302) && method === "POST") {
    const { body: _body, ...rest } = init;
    return { ...rest, method: "GET" };
  }
  return init;
}
function withAccessHeaders(fetch2, token, baseUrl, log) {
  let saidPlain = false;
  const carries = (url) => {
    let base;
    try {
      base = originOf(baseUrl());
    } catch {
      return false;
    }
    const target = originOf(url);
    if (!base || !target || target.origin !== base.origin)
      return false;
    if (!safeOrigin(base)) {
      if (!saidPlain) {
        saidPlain = true;
        log("Access headers dropped: the base URL is plain http on a host that is not loopback");
      }
      return false;
    }
    return token() !== null;
  };
  const once = (init, sameOrigin) => {
    const headers = new Headers(init?.headers);
    const t = sameOrigin ? token() : null;
    if (!sameOrigin) {
      for (const h of CREDENTIAL_HEADERS)
        headers.delete(h);
    } else if (t) {
      headers.set(ID_HEADER, t.clientId);
      headers.set(SECRET_HEADER, t.clientSecret);
    }
    return { ...init, headers };
  };
  return async (url, init) => {
    if (!carries(url))
      return fetch2(url, init);
    if (init?.redirect !== undefined && init.redirect !== "follow") {
      return fetch2(url, once(init, true));
    }
    const start = new URL(url).origin;
    let current = url;
    let req = init ?? {};
    for (let hop = 0;; hop++) {
      const res = await fetch2(current, {
        ...once(req, new URL(current).origin === start),
        redirect: "manual"
      });
      const location = res.headers.get("location");
      if (!REDIRECTS.has(res.status) || !location)
        return res;
      if (hop >= MAX_REDIRECTS) {
        await res.body?.cancel().catch(() => {});
        throw new Error(`more than ${MAX_REDIRECTS} redirects`);
      }
      await res.body?.cancel().catch(() => {});
      req = redirected(req, res.status);
      current = new URL(location, current).toString();
    }
  };
}
function serverFetch(env, fetch2, log, baseUrl, readSecret = (service) => readKeychainSecret(service), now = Date.now) {
  if (!env.CW_ACCESS_CLIENT_ID?.trim() && !env.CW_ACCESS_SECRET_SERVICE?.trim())
    return fetch2;
  let held = null;
  let retryAt = 0;
  const said = new Set;
  const token = () => {
    if (held || now() < retryAt)
      return held;
    const t = accessTokenFrom(env, readSecret);
    if (t === null)
      return null;
    if ("error" in t) {
      retryAt = now() + RETRY_AFTER_MS;
      if (!said.has(t.error)) {
        said.add(t.error);
        log(`Access headers off: ${t.error}`);
      }
      return null;
    }
    log("sending the Access service token on requests to the server");
    held = t;
    return held;
  };
  return withAccessHeaders(fetch2, token, baseUrl, log);
}
// packages/core/src/env-names.ts
var ENV_RENAMES = [
  ["FEEDBACK_BASE_URL", "CW_BASE_URL"],
  ["FEEDBACK_AGENT_NAME", "CW_AGENT_NAME"],
  ["FEEDBACK_AUTHOR", "CW_AUTHOR"],
  ["LIVE_FEEDBACK_SUMMARY_API_KEY", "CW_SUMMARY_API_KEY"]
];
var LEGACY_OF = new Map(ENV_RENAMES.map(([legacy, current]) => [current, legacy]));
function present(v) {
  return v !== undefined && v.trim() !== "";
}
function readRenamedEnv(env, current) {
  const direct = env[current];
  if (present(direct))
    return direct;
  const legacy = LEGACY_OF.get(current);
  if (legacy !== undefined) {
    const old = env[legacy];
    if (present(old))
      return old;
  }
  return direct;
}

// packages/core/src/machine-paths.ts
import { join } from "node:path";
var PRODUCT_SLUG = "claude-workspaces";
var PRODUCT_SLUG_LEGACY = "live-feedback";
var DISCOVERY_DIR_CURRENT = PRODUCT_SLUG;
var DISCOVERY_DIR_LEGACY = PRODUCT_SLUG_LEGACY;
var DISCOVERY_FILE = "server.json";
function discoveryCandidates(home) {
  return [DISCOVERY_DIR_CURRENT, DISCOVERY_DIR_LEGACY].map((dir) => join(home, ".claude", dir, DISCOVERY_FILE));
}
function resolveDiscoveryFile(home, exists) {
  return discoveryCandidates(home).find(exists);
}

// packages/core/src/safe-file.ts
import { createHash, randomBytes } from "node:crypto";
import {
  constants,
  closeSync,
  fchmodSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  renameSync,
  unlinkSync,
  writeSync
} from "node:fs";
import { basename, dirname, join as join2 } from "node:path";
var SMALL_FILE_MAX = 64 * 1024;
function readSmallFile(path, max = SMALL_FILE_MAX) {
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max)
      return null;
    const buf = Buffer.alloc(max + 1);
    let at = 0;
    for (;; ) {
      const n = readSync(fd, buf, at, buf.length - at, at);
      if (n === 0)
        break;
      at += n;
      if (at > max)
        return null;
    }
    return buf.subarray(0, at).toString("utf8");
  } catch {
    return null;
  } finally {
    closeSync(fd);
  }
}
var TEMP_FLAGS = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
var digestOf = (bytes) => createHash("sha256").update(bytes).digest("hex");
function writeTempBeside(path, text, mode = 420) {
  const tmp = join2(dirname(path), `.${basename(path)}.${randomBytes(8).toString("hex")}.tmp`);
  const fd = openSync(tmp, TEMP_FLAGS, mode);
  try {
    fchmodSync(fd, mode);
    const bytes = Buffer.from(text, "utf8");
    let at = 0;
    while (at < bytes.length)
      at += writeSync(fd, bytes, at, bytes.length - at);
    return { tmp, ino: fstatSync(fd).ino, digest: digestOf(bytes) };
  } catch (err) {
    unlinkQuietly(tmp);
    throw err;
  } finally {
    closeSync(fd);
  }
}
function commitTemp(pending, path) {
  try {
    const st = lstatSync(pending.tmp);
    const text = st.isFile() && st.ino === pending.ino ? readSmallFile(pending.tmp, st.size) : null;
    if (text === null || digestOf(Buffer.from(text, "utf8")) !== pending.digest)
      throw new Error(`${pending.tmp} was replaced before the rename`);
    renameSync(pending.tmp, path);
  } catch (err) {
    unlinkQuietly(pending.tmp);
    throw err;
  }
}
function replaceFile(path, text, mode = 420) {
  commitTemp(writeTempBeside(path, text, mode), path);
}
function unlinkQuietly(path) {
  try {
    unlinkSync(path);
  } catch {}
}

// packages/mcp/src/http-client.ts
function readDiscoveryText(path) {
  return readSmallFile(path) ?? "";
}
function resolveBaseUrl(deps) {
  const override = readRenamedEnv(deps.env, "CW_BASE_URL");
  if (override)
    return override;
  const discovery = resolveDiscoveryFile(deps.homedir(), deps.existsSync);
  if (discovery) {
    try {
      const j = JSON.parse(deps.readFileSync(discovery, "utf8"));
      if (j.port)
        return `http://127.0.0.1:${j.port}`;
    } catch {}
  }
  throw new Error("claude-workspaces server not found — start it with `bun run dev` (or set CW_BASE_URL). " + `Looked for a discovery file at ${discoveryCandidates(deps.homedir()).join(" and ")}.`);
}

// packages/mcp/src/relay/board-token-source.ts
import { createHash as createHash2 } from "node:crypto";
import { chmodSync, mkdirSync } from "node:fs";
import { join as join3 } from "node:path";
var SERVICE2 = /^[A-Za-z0-9._-]{1,128}$/;
var TOKEN = /^at[23]\.[A-Za-z0-9._-]{16,1024}$/;
var LOOPBACK2 = new Set(["127.0.0.1", "localhost", "[::1]"]);
var RENEW_EVERY_MS = 12 * 60 * 60 * 1000;
var sha = (s) => createHash2("sha256").update(s).digest("hex");
function boardTokenSource(env, deps) {
  const service = env.CW_BOARD_TOKEN_SERVICE?.trim() ?? "";
  if (!service)
    return null;
  const now = deps.now ?? Date.now;
  const said = new Set;
  const say = (line) => {
    if (said.has(line))
      return;
    said.add(line);
    deps.log(line);
  };
  const statePath = join3(deps.stateDir, `${service}.json`);
  let held = null;
  let from = "";
  let retryAt = 0;
  const fail = (why) => {
    retryAt = now() + RETRY_AFTER_MS;
    say(`board token off: ${why}`);
    return null;
  };
  const load = () => {
    if (!SERVICE2.test(service))
      return fail("CW_BOARD_TOKEN_SERVICE must name a Keychain service");
    let stored;
    try {
      stored = deps.readSecret(service).trim();
    } catch {
      return fail(`the Keychain service ${service} could not be read`);
    }
    if (!TOKEN.test(stored)) {
      return fail(`the Keychain service ${service} does not hold a board agent token`);
    }
    from = sha(stored);
    try {
      const saved = JSON.parse(readSmallFile(statePath, 8192) ?? "");
      if (saved.from === from && typeof saved.value === "string" && TOKEN.test(saved.value)) {
        return saved.value;
      }
    } catch {}
    return stored;
  };
  return {
    current(base) {
      let u;
      try {
        u = new URL(base);
      } catch {
        return null;
      }
      if (u.protocol !== "https:" && !(u.protocol === "http:" && LOOPBACK2.has(u.hostname))) {
        say("board token not sent: the base URL is plain http on a host that is not loopback");
        return null;
      }
      if (held || now() < retryAt)
        return held;
      held = load();
      if (held)
        say(`sending the board agent token from the Keychain service ${service}`);
      return held;
    },
    reset() {
      held = null;
      retryAt = 0;
    },
    renewed(value) {
      if (!TOKEN.test(value) || !from)
        return;
      held = value;
      try {
        mkdirSync(deps.stateDir, { recursive: true, mode: 448 });
        chmodSync(deps.stateDir, 448);
        replaceFile(statePath, JSON.stringify({ value, from }), 384);
      } catch {
        say(`could not keep the renewed board token under ${deps.stateDir}`);
      }
    }
  };
}
function startBoardTokenRenewal(opts) {
  const renew = async () => {
    let base;
    try {
      base = opts.baseUrl().replace(/\/+$/, "");
    } catch {
      return;
    }
    const token = opts.source.current(base);
    if (!token)
      return;
    try {
      const res = await opts.fetch(`${base}/api/board-tokens/refresh`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, accept: "application/json" },
        signal: AbortSignal.timeout(15000)
      });
      const body = res.ok ? await res.json() : {};
      if (typeof body.token === "string" && TOKEN.test(body.token)) {
        opts.source.renewed(body.token);
        return;
      }
      opts.log(`could not renew the board token (${res.status})`);
    } catch {
      opts.log("could not renew the board token: the server is unreachable");
    }
  };
  renew();
  const timer = setInterval(() => void renew(), opts.every ?? RENEW_EVERY_MS);
  timer.unref?.();
  return () => clearInterval(timer);
}

// packages/mcp/src/relay/mock-inline.ts
import { constants as constants2, closeSync as closeSync2, fstatSync as fstatSync2, openSync as openSync2, readFileSync, realpathSync } from "node:fs";
import { extname, isAbsolute } from "node:path";

// packages/mcp/src/relay/relay-wire.ts
var SUPPORTED_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
  "2024-10-07"
];
var present2 = (v) => v !== undefined && v.trim() !== "" ? v : undefined;
var IDENTITY_ENCODING_HEADER = "x-cw-identity-encoding";
var PRINTABLE_ASCII = /^[\x20-\x7e]*$/;
function relayIdentityHeaders(env, cwd) {
  const h = { "x-cw-cwd": cwd };
  const agent = present2(env.CW_AGENT_NAME);
  const legacy = present2(env.FEEDBACK_AGENT_NAME);
  const workspace = present2(env.CW_WORKSPACE_ID) ?? present2(env.FEEDBACK_WORKSPACE_ID);
  const version = present2(env.CW_RELAY_PLUGIN_VERSION);
  if (agent)
    h["x-cw-agent"] = agent;
  if (legacy)
    h["x-cw-agent-legacy"] = legacy;
  if (workspace)
    h["x-cw-workspace"] = workspace.trim();
  if (Object.values(h).some((v) => !PRINTABLE_ASCII.test(v))) {
    for (const [k, v] of Object.entries(h))
      h[k] = encodeURIComponent(v);
    h[IDENTITY_ENCODING_HEADER] = "percent";
  }
  if (version)
    h["x-cw-plugin-root"] = `/${version.trim()}`;
  return h;
}
function neverSent(e) {
  const code = e?.cause?.code ?? e?.code;
  return code === "ECONNREFUSED" || code === "ConnectionRefused" || code === "ENOTFOUND" || code === "ENOENT" || code === "EPERM";
}
function parse(text) {
  try {
    return JSON.parse(text);
  } catch {
    return;
  }
}
var isRecord = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
function refusalText(status, body) {
  const j = parse(body);
  const message = isRecord(j) && typeof j.message === "string" ? j.message : body.slice(0, 300);
  const error = isRecord(j) && typeof j.error === "string" ? ` ${j.error}` : "";
  return `the claude-workspaces server refused this session (${status}${error}): ${message}`;
}
function unavailable(msg, reason) {
  const id = msg.id ?? null;
  const result = (r) => JSON.stringify({ jsonrpc: "2.0", id, result: r });
  if (msg.method === "tools/list")
    return result({ tools: [] });
  if (msg.method === "ping")
    return result({});
  if (msg.method === "tools/call") {
    return result({
      content: [
        {
          type: "text",
          text: `claude-workspaces relay: ${reason}. It keeps retrying; call the tool again shortly.`
        }
      ],
      isError: true
    });
  }
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32603, message: reason } });
}
function localInitialize(msg, version, reason) {
  const params = isRecord(msg.params) ? msg.params : {};
  const asked = params.protocolVersion;
  return JSON.stringify({
    jsonrpc: "2.0",
    id: msg.id ?? null,
    result: {
      protocolVersion: typeof asked === "string" && SUPPORTED_VERSIONS.includes(asked) ? asked : SUPPORTED_VERSIONS[0],
      capabilities: { tools: { listChanged: true }, experimental: { "claude/channel": {} } },
      serverInfo: { name: "claude-workspaces", version },
      instructions: `The claude-workspaces server did not answer when this session started (${reason}). Its tools appear here once it does.`
    }
  });
}

// packages/mcp/src/relay/mock-inline.ts
var MOCK_FILE_MAX_BYTES = 4 * 1024 * 1024;
var MOCK_TOOLS = ["attach_mockup", "bind_mock"];
function readMockFile(path) {
  if (!isAbsolute(path))
    return { problem: "the path must be absolute" };
  if (extname(path).toLowerCase() !== ".html")
    return { problem: "the file must end in .html" };
  let fd;
  try {
    const real = realpathSync(path);
    if (extname(real).toLowerCase() !== ".html")
      return { problem: "it links to a file that does not end in .html" };
    fd = openSync2(real, constants2.O_RDONLY | constants2.O_NONBLOCK);
  } catch (e) {
    return { problem: `it cannot be read (${e.code ?? "error"})` };
  }
  try {
    const stat = fstatSync2(fd);
    if (!stat.isFile())
      return { problem: "it is not a regular file" };
    if (stat.size > MOCK_FILE_MAX_BYTES)
      return { problem: `it is larger than ${MOCK_FILE_MAX_BYTES / (1024 * 1024)} MB` };
    return { html: readFileSync(fd, "utf8") };
  } catch (e) {
    return { problem: `it cannot be read (${e.code ?? "error"})` };
  } finally {
    closeSync2(fd);
  }
}
function inlineMock(msg, read) {
  const params = isRecord(msg.params) ? msg.params : {};
  const args = isRecord(params.arguments) ? params.arguments : {};
  if (!MOCK_TOOLS.includes(params.name))
    return null;
  const { sourceHtmlPath, ...rest } = args;
  if (typeof sourceHtmlPath !== "string" || sourceHtmlPath === "" || args.html !== undefined)
    return null;
  const got = read(sourceHtmlPath);
  if ("html" in got) {
    const sent = { ...msg, params: { ...params, arguments: { ...rest, html: got.html } } };
    return { line: JSON.stringify(sent) };
  }
  const text = `The mock at ${sourceHtmlPath} was not sent: ${got.problem}. Nothing on the board changed.`;
  return {
    refusal: JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id ?? null,
      result: { content: [{ type: "text", text }], isError: true }
    })
  };
}

// packages/mcp/src/relay/auto-attach.ts
var MIN_GAP_MS = 30000;
var present3 = (v) => {
  const t = v?.trim();
  return t ? t : undefined;
};
function autoAttachPlan(env) {
  const workspaceId = present3(env.CW_WORKSPACE_ID) ?? present3(env.FEEDBACK_WORKSPACE_ID);
  const agent = present3(env.CW_AGENT_NAME) ?? present3(env.FEEDBACK_AGENT_NAME);
  if (!workspaceId || !agent)
    return null;
  return { workspaceId, lead: env.CW_LEAD?.trim() === "1" };
}
function autoAttachRequest(plan, n) {
  return {
    jsonrpc: "2.0",
    id: `cw-relay-auto-attach-${n}`,
    method: "tools/call",
    params: {
      name: "attach_agent",
      arguments: { workspaceId: plan.workspaceId, claimSeat: plan.lead, backlog: "channel" }
    }
  };
}
function autoAttachOutcome(plan, answer) {
  const where = `attach_agent on ${plan.workspaceId}`;
  if (answer === null)
    return `auto-attach: ${where} got no answer`;
  const j = parse(answer);
  const result = isRecord(j) && isRecord(j.result) ? j.result : null;
  if (!result || result.isError === true)
    return `auto-attach: ${where} was refused`;
  const first = Array.isArray(result.content) ? result.content[0] : undefined;
  const body = parse(isRecord(first) && typeof first.text === "string" ? first.text : "");
  const seated = isRecord(body) && body.lead === true;
  const line = `auto-attach: ${where} done (lead: ${seated})`;
  return plan.lead && !seated ? `${line}; CW_LEAD=1 but another live agent holds the seat` : line;
}
function createAutoAttacher(deps) {
  let last = Number.NEGATIVE_INFINITY;
  let n = 0;
  return {
    async run() {
      const { plan } = deps;
      if (!plan) {
        deps.log("auto-attach: off (no CW_WORKSPACE_ID or agent name)");
        return;
      }
      if (deps.now() - last < MIN_GAP_MS) {
        deps.log(`auto-attach: skipped, the last attach was under ${MIN_GAP_MS / 1000}s ago`);
        return;
      }
      last = deps.now();
      n += 1;
      let answer = null;
      try {
        answer = await deps.call(JSON.stringify(autoAttachRequest(plan, n)));
      } catch {
        answer = null;
      }
      deps.log(autoAttachOutcome(plan, answer));
    }
  };
}

// packages/mcp/src/relay/pane-wake.ts
var TRANSPORT_NOTICES = new Set(["replay.gap", "watches.restored"]);
var INBOX_FILE = "board-inbox.md";
function paneWakeInbox(env) {
  const root = env.CW_LEAD_ROOT?.trim();
  if (env.CW_LEAD !== "1" || !root)
    return null;
  return `${root.replace(/\/+$/, "")}/${INBOX_FILE}`;
}
function inboxEntry(msg) {
  if (msg.method !== "notifications/claude/channel" || !isRecord(msg.params))
    return null;
  const { content, meta, sent_at: sentAt } = msg.params;
  if (typeof content !== "string" || content.trim() === "")
    return null;
  const m = isRecord(meta) ? meta : {};
  const event = typeof m.event === "string" ? m.event : "";
  if (TRANSPORT_NOTICES.has(event))
    return null;
  const ids = Object.entries(m).filter(([, v]) => typeof v === "string" || typeof v === "number").map(([k, v]) => `${k}=${String(v).replace(/\s+/g, " ")}`).join(" ");
  const at = typeof sentAt === "string" ? sentAt.replace(/\s+/g, " ") : "";
  const longest = Math.max(0, ...(content.match(/`+/g) ?? []).map((run) => run.length));
  const fence = "`".repeat(Math.max(3, longest + 1));
  return `### ${at}${ids ? ` ${ids}` : ""}

${fence}text
${content}
${fence}

`;
}
function createPaneWake(deps) {
  if (deps.path === null)
    return () => {};
  const path = deps.path;
  let failed = false;
  return (msg) => {
    if (!isRecord(msg))
      return;
    const entry = inboxEntry(msg);
    if (entry === null)
      return;
    try {
      deps.append(path, entry);
      failed = false;
    } catch (e) {
      if (!failed)
        deps.log(`pane-wake: could not write ${path}: ${e.message}`);
      failed = true;
    }
  };
}

// packages/mcp/src/relay/relay-core.ts
var DEFAULT_INIT_WAIT_MS = 1e4;
var RETRY_MAX_MS = 15000;
var STREAM_IDLE_MS = 45000;
function createRelay(deps) {
  const sleep = deps.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  const identity = relayIdentityHeaders(deps.env, deps.cwd);
  const named = identity["x-cw-agent"] !== undefined || identity["x-cw-agent-legacy"] !== undefined;
  const version = identity["x-cw-plugin-root"]?.slice(1) ?? "0.0.0";
  let token = null;
  let sid = null;
  let initRequest = null;
  let initAnswer = "";
  let clientInitialized = false;
  let lastReason = "the claude-workspaces server has not answered yet";
  let lastEventId = null;
  let streamGen = 0;
  let streamAbort = null;
  let opening = null;
  let reconnecting = false;
  let closed = false;
  let toolCalls = 0;
  const held = [];
  const base = () => {
    if (deps.boardSocket !== undefined)
      return "http://board-socket";
    try {
      return resolveBaseUrl({ ...deps, env: deps.env }).replace(/\/+$/, "");
    } catch {
      lastReason = "no claude-workspaces server was found (no discovery file, no CW_BASE_URL)";
      return null;
    }
  };
  const headers = (withSession) => ({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    ...identity,
    ...token ? { authorization: `Bearer ${token}` } : {},
    ...withSession && sid ? { "mcp-session-id": sid } : {}
  });
  const appendFile = deps.appendFile;
  const paneWake = createPaneWake({
    path: appendFile ? paneWakeInbox(deps.env) : null,
    append: (path, text) => appendFile?.(path, text),
    log: (line) => deps.log(`[relay] ${line}`)
  });
  const deliver = (line) => {
    paneWake(parse(line));
    if (toolCalls > 0)
      held.push(line);
    else
      deps.write(line);
  };
  const flushHeld = () => {
    while (toolCalls === 0 && held.length > 0)
      deps.write(held.shift());
  };
  function forgetToken() {
    token = null;
    deps.boardToken?.reset();
  }
  async function mint() {
    if (!named || token || deps.boardSocket !== undefined)
      return;
    const b = base();
    if (!b)
      return;
    if (deps.boardToken) {
      token = deps.boardToken.current(b);
      if (!token)
        lastReason = "no board agent token could be read (CW_BOARD_TOKEN_SERVICE)";
      return;
    }
    try {
      const res = await deps.fetch(`${b}/api/agent-token`, {
        headers: { accept: "application/json", ...identity }
      });
      const text = await res.text();
      const j = parse(text);
      if (res.ok && isRecord(j) && typeof j.token === "string" && j.token)
        token = j.token;
      else {
        lastReason = refusalText(res.status, text);
        deps.log(`[relay] agent token: ${lastReason}`);
      }
    } catch {
      lastReason = "the claude-workspaces server is unreachable";
    }
  }
  async function post(body, withSession) {
    const b = base();
    if (!b)
      return { kind: "unreachable", mayHaveRun: false };
    try {
      const res = await deps.fetch(`${b}/mcp`, {
        method: "POST",
        headers: headers(withSession),
        body
      });
      const text = await res.text();
      return {
        kind: "answer",
        status: res.status,
        body: text,
        sid: res.headers.get("mcp-session-id")
      };
    } catch (e) {
      lastReason = "the claude-workspaces server is unreachable";
      return { kind: "unreachable", mayHaveRun: !neverSent(e) };
    }
  }
  function stopStream() {
    streamGen += 1;
    streamAbort?.abort();
    streamAbort = null;
  }
  function dropSession() {
    sid = null;
    stopStream();
  }
  function openUpstream() {
    opening ??= (async () => {
      if (!initRequest)
        return false;
      await mint();
      let r = await post(initRequest, false);
      if (r.kind === "answer" && (r.status === 401 || r.status === 403) && named) {
        forgetToken();
        await mint();
        r = await post(initRequest, false);
      }
      if (r.kind !== "answer")
        return false;
      if (r.status !== 200 || !r.sid) {
        lastReason = refusalText(r.status, r.body);
        return false;
      }
      sid = r.sid;
      initAnswer = r.body;
      if (clientInitialized) {
        await post(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }), true);
        sessionReady();
      }
      return true;
    })().finally(() => {
      opening = null;
    });
    return opening;
  }
  function reconnectInBackground() {
    if (reconnecting || closed)
      return;
    reconnecting = true;
    (async () => {
      let delay = 1000;
      while (!closed && sid === null) {
        await sleep(delay);
        delay = Math.min(delay * 2, RETRY_MAX_MS);
        if (sid !== null)
          break;
        if (await openUpstream()) {
          deps.log("[relay] connected to the claude-workspaces server");
          if (clientInitialized) {
            deps.write(JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }));
          }
        }
      }
      reconnecting = false;
    })();
  }
  const attacher = createAutoAttacher({
    plan: autoAttachPlan(deps.env),
    call: async (body) => {
      const r = await post(body, true);
      return r.kind === "answer" && r.status === 200 ? r.body : null;
    },
    log: (line) => deps.log(`[relay] ${line}`),
    now: () => Date.now()
  });
  function sessionReady() {
    startStream();
    attacher.run();
  }
  function startStream() {
    stopStream();
    const gen = streamGen;
    (async () => {
      let delay = 1000;
      while (!closed && gen === streamGen && sid !== null) {
        const b = base();
        const ac = new AbortController;
        streamAbort = ac;
        let idle = null;
        const touch = () => {
          if (idle)
            clearTimeout(idle);
          idle = setTimeout(() => ac.abort(), STREAM_IDLE_MS);
        };
        try {
          if (!b)
            throw new Error("no server");
          touch();
          const res = await deps.fetch(`${b}/mcp`, {
            method: "GET",
            headers: {
              ...headers(true),
              accept: "text/event-stream",
              ...lastEventId ? { "last-event-id": lastEventId } : {}
            },
            signal: ac.signal
          });
          if (res.status === 200 && res.body) {
            delay = 1000;
            await readEvents(res.body, gen, touch);
          } else {
            await res.text().catch(() => "");
            if ([400, 401, 403, 404].includes(res.status) && gen === streamGen) {
              if (res.status !== 404)
                forgetToken();
              dropSession();
              if (!await openUpstream())
                reconnectInBackground();
              return;
            }
          }
        } catch {} finally {
          if (idle)
            clearTimeout(idle);
        }
        if (closed || gen !== streamGen)
          return;
        await sleep(delay);
        delay = Math.min(delay * 2, RETRY_MAX_MS);
      }
    })();
  }
  async function readEvents(body, gen, touch) {
    const reader = body.getReader();
    const decoder = new TextDecoder;
    let buf = "";
    let data = [];
    let id = null;
    while (gen === streamGen) {
      const { done, value } = await reader.read();
      if (done)
        return;
      touch();
      buf += decoder.decode(value, { stream: true });
      let nl = buf.indexOf(`
`);
      while (nl >= 0) {
        const line = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        nl = buf.indexOf(`
`);
        if (line === "") {
          if (id !== null)
            lastEventId = id;
          if (data.length > 0 && gen === streamGen)
            deliver(data.join(`
`));
          data = [];
          id = null;
        } else if (line.startsWith("data:"))
          data.push(line.slice(5).trimStart());
        else if (line.startsWith("id:"))
          id = line.slice(3).trim();
      }
    }
    await reader.cancel().catch(() => {});
  }
  async function onInitialize(msg, line) {
    initRequest = line;
    const deadline = Date.now() + (deps.initWaitMs ?? DEFAULT_INIT_WAIT_MS);
    let delay = 250;
    for (;; ) {
      if (await openUpstream()) {
        deps.write(initAnswer.trim());
        return;
      }
      if (Date.now() + delay > deadline)
        break;
      await sleep(delay);
      delay = Math.min(delay * 2, 2000);
    }
    deps.log(`[relay] answering initialize locally: ${lastReason}`);
    deps.write(localInitialize(msg, version, lastReason));
    reconnectInBackground();
  }
  async function forward(msg, line) {
    const wantsAnswer = typeof msg.method === "string" && msg.id !== undefined;
    for (let attempt = 0;attempt < 3; attempt++) {
      if (sid === null && !await openUpstream())
        break;
      const r = await post(line, true);
      if (r.kind === "unreachable") {
        if (r.mayHaveRun) {
          const reason = "the connection to the claude-workspaces server dropped mid-request, so the call may or may not have run";
          return wantsAnswer ? unavailable(msg, reason) : null;
        }
        await sleep(500 * (attempt + 1));
        continue;
      }
      if (r.status === 404 || (r.status === 401 || r.status === 403) && named) {
        if (r.status !== 404)
          forgetToken();
        dropSession();
        continue;
      }
      if (r.status === 202 || r.body.trim() === "")
        return null;
      const j = parse(r.body);
      if (isRecord(j) && j.jsonrpc === "2.0")
        return JSON.stringify(j);
      if (Array.isArray(j))
        return JSON.stringify(j);
      return wantsAnswer ? unavailable(msg, refusalText(r.status, r.body)) : null;
    }
    if (sid === null)
      reconnectInBackground();
    return wantsAnswer ? unavailable(msg, lastReason) : null;
  }
  async function handle(line) {
    const msg = parse(line);
    if (!isRecord(msg)) {
      if (Array.isArray(msg)) {
        const answer = await forward({}, line);
        if (answer)
          deps.write(answer);
      } else {
        deps.write(JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" }
        }));
      }
      return;
    }
    if (msg.method === "initialize")
      return onInitialize(msg, line);
    if (msg.method === "notifications/initialized") {
      clientInitialized = true;
      if (sid !== null) {
        await post(line, true);
        sessionReady();
      }
      return;
    }
    const isCall = msg.method === "tools/call";
    const mock = isCall && deps.readMock ? inlineMock(msg, deps.readMock) : null;
    if (mock?.refusal)
      return deps.write(mock.refusal);
    if (isCall)
      toolCalls += 1;
    try {
      const answer = await forward(msg, mock?.line ?? line);
      if (answer !== null)
        deps.write(answer);
    } finally {
      if (isCall) {
        toolCalls -= 1;
        flushHeld();
      }
    }
  }
  return {
    receive(line) {
      if (line.trim() === "")
        return;
      handle(line).catch((e) => deps.log("[relay] message failed:", e));
    },
    async close() {
      closed = true;
      stopStream();
      const b = base();
      if (sid === null || !b)
        return;
      const ac = new AbortController;
      const t = setTimeout(() => ac.abort(), 1000);
      try {
        await deps.fetch(`${b}/mcp`, {
          method: "DELETE",
          headers: headers(true),
          signal: ac.signal
        });
      } catch {} finally {
        clearTimeout(t);
      }
    }
  };
}

// packages/mcp/src/relay/unix-fetch.ts
import { request } from "node:http";
function unixSocketFetch(socketPath) {
  return (url, init = {}) => new Promise((resolve, reject) => {
    const target = new URL(url);
    const headers = {};
    new Headers(init.headers).forEach((value, name) => {
      headers[name] = value;
    });
    const body = init.body == null ? undefined : String(init.body);
    if (body !== undefined)
      headers["content-length"] = String(Buffer.byteLength(body));
    const req = request({
      socketPath,
      path: `${target.pathname}${target.search}`,
      method: init.method ?? "GET",
      headers,
      ...init.signal ? { signal: init.signal } : {}
    }, (res) => resolve(toResponse(res)));
    req.on("error", reject);
    if (body !== undefined)
      req.write(body);
    req.end();
  });
}
function toResponse(res) {
  const headers = new Headers;
  for (const [name, value] of Object.entries(res.headers)) {
    if (value !== undefined)
      headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  const status = res.statusCode ?? 502;
  if (status === 204 || status === 304) {
    res.resume();
    return new Response(null, { status, headers });
  }
  let done = false;
  const body = new ReadableStream({
    start(controller) {
      res.on("data", (chunk) => {
        if (!done)
          controller.enqueue(new Uint8Array(chunk));
      });
      res.on("end", () => {
        if (done)
          return;
        done = true;
        controller.close();
      });
      res.on("close", () => {
        if (done)
          return;
        done = true;
        controller.error(new Error("the board socket closed the response"));
      });
    },
    cancel() {
      done = true;
      res.destroy();
    }
  });
  return new Response(body, { status, headers });
}

// packages/mcp/src/relay/main.ts
var boardSocket = process.env.CW_BOARD_SOCKET?.trim() || undefined;
var say = (line) => console.error(`[relay] ${line}`);
var baseUrl = () => resolveBaseUrl({ env: process.env, homedir, existsSync, readFileSync: readDiscoveryText });
var toServer = boardSocket ? unixSocketFetch(boardSocket) : serverFetch(process.env, (url, init) => fetch(url, init), say, baseUrl);
var boardToken = boardSocket ? null : boardTokenSource(process.env, {
  readSecret: (service) => readKeychainSecret(service),
  stateDir: join4(homedir(), ".claude", "claude-workspaces", "board-tokens"),
  log: say
});
if (boardToken)
  startBoardTokenRenewal({ source: boardToken, fetch: toServer, baseUrl, log: say });
var relay = createRelay({
  env: process.env,
  cwd: process.cwd(),
  homedir,
  existsSync,
  readFileSync: readDiscoveryText,
  fetch: toServer,
  ...boardSocket ? { boardSocket } : {},
  ...boardToken ? { boardToken } : {},
  ...boardSocket || boardToken ? { readMock: readMockFile } : {},
  write: (line) => {
    process.stdout.write(`${line}
`);
  },
  log: (...args) => console.error(...args),
  appendFile: (path, text) => appendFileSync(path, text, { mode: 384 }),
  ...process.env.CW_RELAY_INIT_WAIT_MS !== undefined ? { initWaitMs: Number(process.env.CW_RELAY_INIT_WAIT_MS) || 0 } : {}
});
console.error(`[relay] node relay started${boardSocket ? " on a board socket" : ""}`);
var buf = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buf += chunk;
  let nl = buf.indexOf(`
`);
  while (nl >= 0) {
    relay.receive(buf.slice(0, nl));
    buf = buf.slice(nl + 1);
    nl = buf.indexOf(`
`);
  }
});
process.stdin.on("end", () => {
  if (buf.trim() !== "")
    relay.receive(buf);
  relay.close().finally(() => process.exit(0));
});
