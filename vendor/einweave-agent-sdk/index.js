import {
  isResendSafe,
  isAddressed2,
  PROTOCOL_VERSION2,
  CONNECTION_KINDS2,
  TURN_STATES2,
  TURN_THREADS_KEPT2,
  CHANGE_REPLAY_MAX2,
  SESSION_DETAIL_KEYS2,
  MAX_ACK_IDS2,
  WS_CLOSE_REASONS2,
  classifyClose2,
  reconnectDelay2,
  closeOutcome2,
  userAgent2,
  principalLabel2,
  parseThreadRef2,
  sessionTag2,
  SENDER_HUE_COUNT2,
  senderHueIndex2,
  said,
  saidList,
  json,
  quoted,
  word,
  prose,
  principalText,
  tellsLoss2,
  lossNote2,
  replyRule2,
  randomB64url,
  softwareSigner2,
  generateSoftwareKey2,
  deadline2,
  apiOrigin2,
  workspaceUrl2,
  workspaceSocketUrl2,
  htuOf2,
  dpopProof2,
  Clock2,
  joinStateSeq2,
  isOAuthError2,
  assertNever2,
  classifyTokenError2,
  supportsKeyCredentials2,
  TokenClient2,
  isKeyAlreadyEnrolled2
} from "./index-xaadfsd1.js";

// src/runtime/runtime.ts
function unref(handle) {
  handle?.unref?.();
}
var defaultTimer = {
  setTimeout(fn, ms, opts) {
    const h = setTimeout(fn, ms);
    if (opts?.unref)
      unref(h);
    return { clear: () => clearTimeout(h) };
  },
  setInterval(fn, ms, opts) {
    const h = setInterval(fn, ms);
    if (opts?.unref)
      unref(h);
    return { clear: () => clearInterval(h) };
  }
};
function detectRuntimeIdentity() {
  const proc = globalThis.process;
  const versions = proc?.versions;
  const [runtimeName, runtimeVersion] = versions?.bun ? ["bun", versions.bun] : versions?.node ? ["node", versions.node] : ["unknown", "0.0.0"];
  return { runtimeName, runtimeVersion, os: proc?.platform ?? "unknown", arch: proc?.arch ?? "unknown" };
}
function createRuntime(ports = {}) {
  return {
    fetch: ports.fetch ?? ((input, init) => globalThis.fetch(input, init)),
    WebSocket: ports.WebSocket ?? globalThis.WebSocket,
    timer: ports.timer ?? defaultTimer,
    clock: ports.clock ?? { now: () => Date.now() },
    random: ports.random ?? Math.random,
    userAgent: ports.userAgent ?? detectRuntimeIdentity()
  };
}
// src/runtime/ports.ts
var WS_READY_STATE = { CONNECTING: 0, OPEN: 1, CLOSING: 2, CLOSED: 3 };
// src/runtime/errors.ts
class AgentClientError extends Error {
  name = "AgentClientError";
  code;
  reason;
  retryAfterS;
  minimum;
  installedApiUrl;
  configuredApiUrl;
  constructor(i) {
    super(i.message ?? i.code, i.cause !== undefined ? { cause: i.cause } : undefined);
    this.code = i.code;
    this.reason = i.reason;
    this.retryAfterS = i.retryAfterS;
    this.minimum = i.minimum;
    this.installedApiUrl = i.installedApiUrl;
    this.configuredApiUrl = i.configuredApiUrl;
  }
}
function isAgentClientError(e) {
  const o = e;
  return typeof o === "object" && o !== null && o.name === "AgentClientError" && typeof o.code === "string";
}
var TERMINAL = new Set([
  "installation_gone",
  "session_revoked",
  "session_limit",
  "corrupt_state",
  "update_required",
  "too_old",
  "refused",
  "server_mismatch",
  "clock"
]);
function isTerminalCredentialError(e) {
  return isAgentClientError(e) && TERMINAL.has(e.code);
}

// src/runtime/async-channel.ts
class AsyncChannel {
  maxSize;
  buf = [];
  waiting = [];
  ended = false;
  constructor(maxSize = 0) {
    this.maxSize = maxSize;
  }
  push(item) {
    if (this.ended)
      return;
    if (this.waiting.length > 0) {
      this.waiting.shift()({ value: item, done: false });
      return;
    }
    this.buf.push(item);
    if (this.maxSize > 0 && this.buf.length > this.maxSize)
      return this.buf.shift();
    return;
  }
  end() {
    if (this.ended)
      return;
    this.ended = true;
    for (const resolve of this.waiting.splice(0))
      resolve({ value: undefined, done: true });
  }
  [Symbol.asyncIterator]() {
    return {
      next: () => {
        if (this.buf.length > 0)
          return Promise.resolve({ value: this.buf.shift(), done: false });
        if (this.ended)
          return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.waiting.push(resolve));
      }
    };
  }
}

// src/runtime/pending.ts
var DEFAULT_MAX = 1000;

class Pending {
  opts;
  held = new Map;
  constructor(opts = {}) {
    this.opts = opts;
  }
  get size() {
    return this.held.size;
  }
  has(id) {
    return this.held.has(id);
  }
  add(entry) {
    if (this.held.has(entry.id))
      return false;
    this.held.set(entry.id, { ...entry });
    const max = this.opts.maxSize ?? DEFAULT_MAX;
    while (this.held.size > max) {
      const oldest = this.held.keys().next().value;
      if (oldest === undefined)
        break;
      this.held.delete(oldest);
    }
    return true;
  }
  markPushed(id, at) {
    const e = this.held.get(id);
    if (e)
      e.pushedAt = at;
  }
  list() {
    return [...this.held.values()].map((e) => ({ ...e }));
  }
  confirm(ids) {
    const taken = [];
    for (const id of ids) {
      if (this.held.delete(id))
        taken.push(id);
    }
    if (taken.length > 0)
      this.opts.onConfirm?.(taken);
    return taken;
  }
  remove(ids) {
    for (const id of ids)
      this.held.delete(id);
  }
}

// src/runtime/session.ts
var REMINT_REARM_MS = 30000;
var DEFAULT_LIVENESS_MS = 90000;
var DEFAULT_STANDBY_RETRY_MS = 30000;
var DEFAULT_BUFFER_SIZE = 1000;
var DEFAULT_RECONCILE_MS = 15 * 60000;
var CHANGE_SEEN_KEPT = CHANGE_REPLAY_MAX2;
var RECONCILE_PAGE = 200;
var DEFAULT_STATUS_BUFFER_SIZE = 100;
var SETTLED_MAX = 1e4;
var OWN_SENT_MAX = 1000;
var CHECKPOINT = { mode: "checkpoint" };
function stopKindFromClose(outcome) {
  if (outcome.stop === "superseded")
    return "superseded";
  if (outcome.stop === "too-old")
    return "too-old";
  if (outcome.stop === "session-in-use")
    return "session-in-use";
  if (outcome.stop === "gateway-taken-over")
    return "gateway-taken-over";
  if (outcome.stop === "kind-not-allowed")
    return "kind-not-allowed";
  if (outcome.stop === "conversation-replaced")
    return "conversation-replaced";
  if (outcome.stop === "protocol-unsupported")
    return "protocol-unsupported";
  if (outcome.stop === "workspace-not-found")
    return "workspace-not-found";
  return "revoked";
}

class Session {
  rt;
  client;
  opts;
  pending;
  ws = null;
  started = false;
  reconnectTimer = null;
  watchdogTimer = null;
  standbyTimer = null;
  reconcileTimer = null;
  reconcileRunning = false;
  reconcileQueued = null;
  lock;
  reconnectAttempt = 0;
  lastClose = { cls: "transient" };
  authenticatedAt = null;
  details = null;
  declaredOnce = false;
  title = UNSET;
  titleSent = UNSET;
  namingNow = null;
  declaredTitle = false;
  serverNames = false;
  drift = "none";
  remintedAfter4001 = false;
  sockBearer;
  sockGrant = null;
  draining = false;
  stopped = null;
  resolveClosed;
  closedPromise;
  myContextId = null;
  myName = null;
  agentId;
  agentName;
  heartbeatMs = null;
  seq = { grantId: null, last: 0, saved: 0, epoch: 0 };
  seqWrites = Promise.resolve();
  change = { grantId: null, cursor: null };
  changeSeen = new Set;
  persistOnTake = new Map;
  lastChangeStatus = null;
  queuedResync = null;
  changeWrites = Promise.resolve();
  lastSequencedAt = 0;
  adapter;
  settled = new Map;
  ownMessageIds = new Set;
  acks = { model: new Set, dismissed: new Set };
  turnState = null;
  turnSince = 0;
  turnThreadList = [];
  turnClaims = false;
  turnSent = null;
  turnScheduled = false;
  acksScheduled = false;
  pushQueue = [];
  pushing = false;
  statusChannel;
  unsubscribeRotation;
  unsubscribeLockLost;
  constructor(rt, client, opts) {
    this.rt = rt;
    this.client = client;
    this.opts = opts;
    if (!opts || typeof opts !== "object" || opts.kind === undefined) {
      throw new TypeError('session options with kind are required: client.session({ kind: "session" | "gateway" | "observer" })');
    }
    if (!CONNECTION_KINDS2.includes(opts.kind)) {
      throw new TypeError(`session kind must be "gateway", "session" or "observer", not ${JSON.stringify(opts.kind)}`);
    }
    let resolve;
    this.closedPromise = new Promise((r) => resolve = r);
    this.resolveClosed = resolve;
    this.adapter = opts.adapter ?? CHECKPOINT;
    this.pending = new Pending({ onConfirm: (ids) => this.ack(ids, "model") });
    this.statusChannel = new AsyncChannel(DEFAULT_STATUS_BUFFER_SIZE);
    this.lock = opts.lock;
    this.unsubscribeRotation = client.onAccessRotated((frame) => this.sendReauth(frame));
    this.unsubscribeLockLost = opts.lock ? opts.lock.onLost(() => {
      const sock = this.ws;
      this.ws = null;
      if (sock) {
        try {
          sock.close();
        } catch {}
      }
      this.client.invalidateAccess();
      this.finish({ kind: "superseded" });
    }) : null;
    if (opts.autoConnect !== false)
      this.start();
  }
  start() {
    if (this.started)
      return;
    this.started = true;
    this.connectOrStandby();
  }
  status() {
    const channel = this.statusChannel;
    return {
      [Symbol.asyncIterator]: () => {
        const it = channel[Symbol.asyncIterator]();
        return {
          next: async () => {
            const r = await it.next();
            if (!r.done)
              this.statusTaken(r.value);
            return r;
          }
        };
      }
    };
  }
  self() {
    return { contextId: this.myContextId, agentId: this.agentId, ownMessageIds: this.ownMessageIds };
  }
  lastSeq() {
    return this.seq.saved;
  }
  stopReason() {
    return this.stopped;
  }
  closed() {
    return this.closedPromise;
  }
  async send(channelId, content, opts = {}) {
    const result = await this.client.api.messages.create(channelId, { content, ...opts });
    if (result.id)
      this.rememberOwnSend(result.id);
    return result;
  }
  async reply(threadId, content, opts = {}) {
    const result = await this.client.api.threads.reply(threadId, { content, ...opts });
    if (result.id)
      this.rememberOwnSend(result.id);
    return result;
  }
  ack(ids, how) {
    const list = [...new Set(ids)].filter((id) => typeof id === "string" && id.length > 0);
    if (list.length === 0)
      return;
    this.pending.remove(list);
    for (const id of list) {
      if (how === "dismissed" && this.settled.get(id) === "model")
        continue;
      this.settle(id, how);
      this.acks[how].add(id);
    }
    this.scheduleAcks();
  }
  turn(state) {
    if (!TURN_STATES2.includes(state))
      return;
    if (state === this.turnState)
      return;
    this.turnState = state;
    this.turnSince = this.rt.clock.now();
    if (state === "idle")
      this.turnThreadList = [];
    this.scheduleTurn();
  }
  turnThreads(ids) {
    const next = [];
    for (const id of ids) {
      if (typeof id !== "string" || id.length === 0 || next.includes(id))
        continue;
      next.push(id);
      if (next.length === TURN_THREADS_KEPT2)
        break;
    }
    this.turnClaims = true;
    this.turnThreadList = next;
    this.scheduleTurn();
  }
  addTurnThread(id) {
    this.turnClaims = true;
    if (typeof id !== "string" || id.length === 0 || this.turnThreadList.includes(id))
      return;
    this.turnThreadList = [id, ...this.turnThreadList].slice(0, TURN_THREADS_KEPT2);
    this.scheduleTurn();
  }
  removeTurnThread(id) {
    this.turnClaims = true;
    this.dropTurnThread(id);
  }
  dropTurnThread(id) {
    if (!this.turnThreadList.includes(id))
      return;
    this.turnThreadList = this.turnThreadList.filter((t) => t !== id);
    this.scheduleTurn();
  }
  scheduleTurn() {
    if (this.turnScheduled)
      return;
    this.turnScheduled = true;
    Promise.resolve().then(() => {
      this.turnScheduled = false;
      this.flushTurn();
    });
  }
  flushTurn() {
    if (this.authenticatedAt === null || this.turnState === null)
      return;
    const state = this.turnState;
    const threads = this.turnClaims ? state === "idle" ? [] : [...this.turnThreadList] : undefined;
    const key = JSON.stringify([state, this.turnSince, threads ?? null]);
    if (key === this.turnSent)
      return;
    const stateAgeMs = Math.max(0, this.rt.clock.now() - this.turnSince);
    if (this.sendJson({ type: "turn", state, ...threads ? { threads } : {}, stateAgeMs }))
      this.turnSent = key;
  }
  setDetails(details) {
    const next = pickDetails(details);
    if (this.details && JSON.stringify(this.details) === JSON.stringify(next))
      return;
    this.details = next;
    if (this.authenticatedAt !== null)
      this.sendJson({ type: "session_details", details: next });
  }
  setTitle(title, source) {
    if (title !== null && typeof title !== "string")
      throw new TypeError("setTitle needs a string or null");
    if (typeof source !== "string")
      throw new TypeError("setTitle needs a source");
    this.title = { value: title, source };
    this.flushTitle();
  }
  reportTitleDrift() {
    if (this.drift !== "none")
      return;
    this.drift = "wanted";
    this.flushDrift();
  }
  naming() {
    return this.namingNow;
  }
  titleGateOpen() {
    return this.authenticatedAt !== null && this.declaredTitle && this.namingNow?.nameFollowsRuntime === true;
  }
  flushTitle() {
    if (this.title === UNSET || !this.titleGateOpen())
      return;
    const { value, source } = this.title;
    if (this.titleSent !== UNSET && this.titleSent === value)
      return;
    if (this.sendJson({ type: "session_title", title: value, source }))
      this.titleSent = value;
  }
  flushDrift() {
    if (this.drift !== "wanted" || this.authenticatedAt === null || !this.serverNames)
      return;
    if (this.sendJson({ type: "title_drift" }))
      this.drift = "sent";
  }
  resetSocketNaming() {
    this.namingNow = null;
    this.serverNames = false;
  }
  applyNaming(raw) {
    const n = parseNaming(raw);
    const wasOpen = this.namingNow?.nameFollowsRuntime === true;
    this.namingNow = n;
    if (!wasOpen && n?.nameFollowsRuntime === true)
      this.titleSent = UNSET;
    return n;
  }
  async drain() {
    if (this.stopped)
      return;
    this.draining = true;
    this.flushAcks();
    this.flushTurn();
    this.clearReconnectTimer();
    this.clearWatchdog();
    this.clearStandbyRetry();
    const sock = this.ws;
    this.ws = null;
    if (sock) {
      try {
        sock.close(1000, "drain");
      } catch {}
    }
    this.finish({ kind: "drain" });
  }
  emitStatus(s) {
    const dropped = this.statusChannel.push(s);
    if (dropped)
      this.statusDropped(dropped);
  }
  statusDropped(d) {
    this.persistOnTake.delete(d);
    if (d.kind !== "change" && d.kind !== "resync")
      return;
    if (d === this.queuedResync)
      this.queuedResync = null;
    if (this.queuedResync)
      return;
    this.queueChange({ kind: "resync", reason: "gap" });
  }
  queueChange(s) {
    this.lastChangeStatus = s;
    if (s.kind === "resync")
      this.queuedResync = s;
    this.emitStatus(s);
  }
  statusTaken(s) {
    if (s === this.lastChangeStatus)
      this.lastChangeStatus = null;
    if (s === this.queuedResync)
      this.queuedResync = null;
    const w = this.persistOnTake.get(s);
    if (!w)
      return;
    this.persistOnTake.delete(s);
    this.storeChangeCursor(w.grantId, w.cursor);
  }
  clearWatchdog() {
    this.watchdogTimer?.clear();
    this.watchdogTimer = null;
  }
  clearReconnectTimer() {
    this.reconnectTimer?.clear();
    this.reconnectTimer = null;
  }
  clearStandbyRetry() {
    this.standbyTimer?.clear();
    this.standbyTimer = null;
  }
  async connectOrStandby() {
    if (this.draining || this.stopped)
      return;
    if (this.lock) {
      const decision = await this.lock.acquire();
      if (this.draining || this.stopped)
        return;
      if (decision === "lost")
        return;
      if (decision === "standby") {
        const holder = await this.lock.holder().catch(() => null);
        if (this.draining || this.stopped)
          return;
        this.emitStatus({ kind: "standby", ...holder ? { holder } : {} });
        this.armStandbyRetry();
        return;
      }
    }
    this.clearStandbyRetry();
    this.connect();
  }
  armStandbyRetry() {
    if (this.standbyTimer)
      return;
    this.standbyTimer = this.rt.timer.setTimeout(() => {
      this.standbyTimer = null;
      this.connectOrStandby();
    }, this.opts.standbyRetryMs ?? DEFAULT_STANDBY_RETRY_MS);
  }
  async useGrant(grantId) {
    if (grantId === this.seq.grantId)
      return;
    let stored = null;
    if (grantId && this.opts.seqStore) {
      try {
        stored = await this.opts.seqStore.load(grantId);
      } catch {
        stored = null;
      }
    }
    const n = stored !== null && Number.isSafeInteger(stored) && stored > 0 ? stored : 0;
    this.seq = { grantId, last: n, saved: n, epoch: this.seq.epoch + 1 };
    let cursor = null;
    if (grantId && this.opts.seqStore) {
      try {
        cursor = await this.opts.seqStore.loadChangeCursor(grantId);
      } catch {
        cursor = null;
      }
    }
    this.change = { grantId, cursor: typeof cursor === "string" && cursor ? cursor : null };
  }
  async connect() {
    if (this.draining || this.stopped)
      return;
    this.authenticatedAt = null;
    this.resetSocketNaming();
    this.clearWatchdog();
    let cred;
    try {
      cred = await this.client.wsAuth();
    } catch (err) {
      this.credentialFailure(null, err);
      return;
    }
    if (this.draining || this.stopped)
      return;
    await this.useGrant(this.client.grant()?.sessionId ?? null);
    if (this.draining || this.stopped)
      return;
    let sock;
    try {
      sock = new this.rt.WebSocket(`${cred.url}?v=${PROTOCOL_VERSION2}`);
    } catch (err) {
      this.credentialFailure(null, err);
      return;
    }
    this.ws = sock;
    this.sockBearer = cred.token;
    this.sockGrant = this.client.grant();
    let lastInboundAt = this.rt.clock.now();
    sock.addEventListener("open", async () => {
      const lockHeld = this.lock ? await this.lock.isHeld() : false;
      if (this.ws !== sock)
        return;
      const sessionInfo = {
        ...withDetails(typeof this.opts.sessionInfo === "function" ? this.opts.sessionInfo() : this.opts.sessionInfo, this.details),
        sessionKey: this.client.sessionKey(),
        softwareId: this.client.softwareId(),
        clientVersion: this.client.softwareVersion()
      };
      delete sessionInfo.sessionTitle;
      const capabilities = this.opts.clientCapabilities === undefined ? undefined : [...new Set(readCapabilities(this.opts.clientCapabilities))];
      this.declaredTitle = capabilities?.includes("session_title") ?? false;
      const supersede = lockHeld || this.opts.supersede === true;
      try {
        sock.send(JSON.stringify({
          type: "auth",
          v: PROTOCOL_VERSION2,
          token: cred.token,
          dpop: cred.dpop,
          lastSeq: this.seq.saved,
          kind: this.opts.kind,
          ...!this.declaredOnce && this.opts.scope ? { scope: this.opts.scope } : {},
          ...!this.declaredOnce && this.opts.takeover ? { takeover: this.opts.takeover } : {},
          ...!this.declaredOnce && this.opts.replaces ? { replaces: this.opts.replaces } : {},
          sessionInfo,
          ...capabilities ? { clientCapabilities: capabilities } : {},
          changeCursor: this.change.cursor ?? "",
          ...supersede ? { supersede: true } : {},
          ...this.opts.interactive !== undefined ? { interactive: this.opts.interactive === true } : {}
        }));
      } catch {}
    });
    sock.addEventListener("message", (ev) => {
      lastInboundAt = this.rt.clock.now();
      if (this.ws !== sock)
        return;
      this.onFrame(String(ev.data));
    });
    sock.addEventListener("close", (ev) => {
      if (this.ws !== sock)
        return;
      this.clearWatchdog();
      this.clearReconcile();
      this.ws = null;
      const authenticatedFor = this.authenticatedAt === null ? 0 : this.rt.clock.now() - this.authenticatedAt;
      this.authenticatedAt = null;
      const code = ev.code;
      const reason = ev.reason || undefined;
      const cls = classifyClose2(code, reason);
      if (cls !== this.lastClose.cls)
        this.reconnectAttempt = 0;
      this.lastClose = { cls, code, reason };
      this.emitStatus({ kind: "closed", code, reason, cls });
      if (cls === "expired" || cls === "evicted" || code === 4001)
        this.client.invalidateAccess(this.sockBearer);
      if (cls === "superseded") {
        this.client.invalidateAccess(this.sockBearer);
        (this.lock ? this.lock.holder().catch(() => null) : Promise.resolve(null)).then((h) => {
          const holder = h && typeof h.pid === "number" ? { pid: h.pid, ...h.version !== undefined ? { version: h.version } : {} } : undefined;
          this.finish({
            kind: "superseded",
            close: closeOutcome2(cls, code, reason, { myVersion: this.client.softwareVersion(), ...holder ? { holder } : {} })
          });
          this.lock?.markLost();
        });
        return;
      }
      if (cls === "too-old" || cls === "session-in-use" || cls === "gateway-taken-over" || cls === "kind-not-allowed" || cls === "conversation-replaced" || cls === "protocol-unsupported" || cls === "workspace-not-found") {
        const outcome = closeOutcome2(cls, code, reason, { myVersion: this.client.softwareVersion() });
        this.finish({ kind: stopKindFromClose(outcome), close: outcome });
        return;
      }
      if (cls === "revoked" && reason === WS_CLOSE_REASONS2.sessionRevoked)
        this.client.sessionRevoked(this.sockGrant?.sessionId ?? null);
      if (cls === "revoked" && (reason === WS_CLOSE_REASONS2.installationRevoked || reason === WS_CLOSE_REASONS2.installationLocked)) {
        this.client.installationRevoked(this.sockGrant?.installationId ?? null).catch(() => "absent").then((r) => {
          if (this.ws !== null && this.ws !== sock)
            return;
          if (r === "switched") {
            this.lastClose = { cls: "transient" };
            this.scheduleReconnect();
          } else {
            this.finish({
              kind: "revoked",
              close: closeOutcome2(cls, code, reason, { keyDeleted: r === "deleted", myVersion: this.client.softwareVersion() })
            });
          }
        });
        return;
      }
      if (cls === "revoked") {
        this.finish({ kind: "revoked", close: closeOutcome2(cls, code, reason, { myVersion: this.client.softwareVersion() }) });
        return;
      }
      if (authenticatedFor >= REMINT_REARM_MS)
        this.remintedAfter4001 = false;
      const immediate = code === 4001 && !this.remintedAfter4001;
      if (immediate)
        this.remintedAfter4001 = true;
      this.scheduleReconnect(immediate);
    });
    sock.addEventListener("error", () => {});
    this.watchdogTimer = this.rt.timer.setInterval(() => {
      if (this.rt.clock.now() - lastInboundAt < this.livenessMs())
        return;
      const wasCurrent = this.ws === sock;
      if (wasCurrent)
        this.ws = null;
      this.clearWatchdog();
      this.clearReconcile();
      try {
        sock.close();
      } catch {}
      if (wasCurrent)
        this.scheduleReconnect();
    }, Math.max(1, Math.floor(this.livenessMs() / 3)), { unref: true });
  }
  livenessMs() {
    if (this.opts.livenessTimeoutMs !== undefined)
      return this.opts.livenessTimeoutMs;
    return this.heartbeatMs !== null ? this.heartbeatMs * 3 : DEFAULT_LIVENESS_MS;
  }
  credentialFailure(sock, err) {
    if (sock !== null && this.ws !== sock)
      return;
    this.ws = null;
    this.clearWatchdog();
    this.clearReconcile();
    if (sock) {
      try {
        sock.close();
      } catch {}
    }
    if (isTerminalCredentialError(err)) {
      const kind = isAgentClientError(err) && err.code === "too_old" ? "too-old" : "credential";
      this.finish({ kind, credential: err });
      return;
    }
    const code = isAgentClientError(err) ? err.code : undefined;
    if (code === "rate_limited" || code === "suspended" || code === "server_too_old" || code === "not_enrolled") {
      this.lastClose = { cls: "credential" };
      const minDelayMs = code !== "not_enrolled" && isAgentClientError(err) && typeof err.retryAfterS === "number" ? Math.max(0, err.retryAfterS) * 1000 : 0;
      this.scheduleReconnect(false, minDelayMs, err);
      return;
    }
    this.lastClose = { cls: "transient" };
    this.scheduleReconnect();
  }
  scheduleReconnect(immediate = false, minDelayMs = 0, credential) {
    if (this.draining || this.stopped)
      return;
    if (this.reconnectTimer)
      return;
    if (!immediate)
      this.reconnectAttempt++;
    let delayMs = immediate ? 0 : reconnectDelay2(this.reconnectAttempt, this.lastClose.cls, this.rt.random);
    if (delayMs === null)
      return;
    if (minDelayMs > delayMs)
      delayMs = minDelayMs;
    this.emitStatus({ kind: "reconnecting", attempt: this.reconnectAttempt, delayMs, cls: this.lastClose.cls, ...credential ? { credential } : {} });
    this.reconnectTimer = this.rt.timer.setTimeout(() => {
      this.reconnectTimer = null;
      this.connectOrStandby();
    }, delayMs);
  }
  finish(stop) {
    if (this.stopped)
      return;
    this.stopped = stop;
    this.clearReconnectTimer();
    this.clearWatchdog();
    this.clearStandbyRetry();
    this.clearReconcile();
    this.unsubscribeRotation();
    this.unsubscribeLockLost?.();
    this.lock?.release();
    this.pushQueue.length = 0;
    this.adapter.close?.();
    this.emitStatus({ kind: "stopped", stop });
    this.statusChannel.end();
    this.resolveClosed(stop);
  }
  sendReauth(frame) {
    if (this.ws && this.ws.readyState === WS_READY_STATE.OPEN && this.authenticatedAt !== null) {
      try {
        this.ws.send(JSON.stringify({ type: "reauth", token: frame.token, dpop: frame.dpop }));
        this.sockBearer = frame.token;
        this.sockGrant = this.client.grant();
      } catch {}
    }
  }
  sendJson(frame) {
    if (!this.ws || this.ws.readyState !== WS_READY_STATE.OPEN)
      return false;
    try {
      this.ws.send(JSON.stringify(frame));
      return true;
    } catch {
      return false;
    }
  }
  scheduleAcks() {
    if (this.acksScheduled)
      return;
    this.acksScheduled = true;
    Promise.resolve().then(() => {
      this.acksScheduled = false;
      this.flushAcks();
    });
  }
  flushAcks() {
    if (this.authenticatedAt === null)
      return;
    for (const how of ["model", "dismissed"]) {
      const queued = [...this.acks[how]];
      for (let i = 0;i < queued.length; i += MAX_ACK_IDS2) {
        const ids = queued.slice(i, i + MAX_ACK_IDS2);
        if (!this.sendJson({ type: "ack", ids, how }))
          return;
        for (const id of ids)
          this.acks[how].delete(id);
      }
    }
  }
  noteSeq(seq) {
    this.lastSequencedAt = this.rt.clock.now();
    if (!(seq > this.seq.last))
      return;
    this.seq.last = seq;
    const { grantId, epoch } = this.seq;
    if (!grantId)
      return;
    const store = this.opts.seqStore;
    if (!store) {
      this.seq.saved = seq;
      return;
    }
    this.seqWrites = this.seqWrites.then(() => store.save(grantId, seq)).then(() => {
      if (this.seq.epoch === epoch && seq > this.seq.saved)
        this.seq.saved = seq;
    }, () => {});
  }
  keepChangeCursor(cursor) {
    this.change.cursor = cursor;
    const { grantId } = this.change;
    if (!cursor || !grantId)
      return;
    if (this.lastChangeStatus)
      this.persistOnTake.set(this.lastChangeStatus, { grantId, cursor });
    else
      this.storeChangeCursor(grantId, cursor);
  }
  storeChangeCursor(grantId, cursor) {
    const store = this.opts.seqStore;
    if (!store)
      return;
    this.changeWrites = this.changeWrites.then(() => store.saveChangeCursor(grantId, cursor)).catch(() => {});
  }
  clearReconcile() {
    this.reconcileTimer?.clear();
    this.reconcileTimer = null;
  }
  armReconcile() {
    this.clearReconcile();
    const after = this.opts.reconcileAfterMs ?? DEFAULT_RECONCILE_MS;
    this.lastSequencedAt = this.rt.clock.now();
    this.reconcileTimer = this.rt.timer.setInterval(() => {
      if (this.authenticatedAt === null || this.rt.clock.now() - this.lastSequencedAt < after)
        return;
      this.lastSequencedAt = this.rt.clock.now();
      this.reconcile().catch(() => {});
    }, Math.max(1, Math.min(after, 60000)), { unref: true });
  }
  reconcile() {
    if (this.stopped)
      return Promise.resolve({ delivered: 0 });
    if (!this.reconcileRunning)
      return this.runReconcile();
    if (!this.reconcileQueued) {
      let resolve;
      let reject;
      const promise = new Promise((res, rej) => (resolve = res, reject = rej));
      this.reconcileQueued = { promise, resolve, reject };
    }
    return this.reconcileQueued.promise;
  }
  runReconcile() {
    this.reconcileRunning = true;
    const run = this.fetchOwed();
    const next = () => {
      const queued = this.reconcileQueued;
      this.reconcileQueued = null;
      if (!queued || this.stopped) {
        this.reconcileRunning = false;
        queued?.resolve({ delivered: 0 });
        return;
      }
      this.runReconcile().then(queued.resolve, queued.reject);
    };
    run.then(next, next);
    return run;
  }
  async fetchOwed() {
    let delivered = 0;
    let after;
    for (;; ) {
      const res = await this.client.api.deliveries.list({ limit: RECONCILE_PAGE, after });
      if (this.stopped)
        return { delivered };
      for (const e of res.entries ?? []) {
        const entry = entryFrom({ type: e.kind, payload: e.payload }, true);
        if (entry && this.deliver(entry))
          delivered++;
      }
      const next = typeof res.next === "string" ? res.next : null;
      if (next === null || next === after)
        return { delivered };
      after = next;
    }
  }
  async readDeliveries(opts = {}) {
    if (this.stopped)
      throw new Error("session stopped");
    const res = await this.client.api.deliveries.list(opts);
    if (this.stopped)
      throw new Error("session stopped");
    const entries = [];
    for (const e of res.entries ?? []) {
      if (!e || typeof e.payload !== "object" || e.payload === null)
        continue;
      const entry = entryFrom({ type: e.kind, payload: e.payload });
      if (entry)
        entries.push(entry);
    }
    return { entries, next: typeof res.next === "string" ? res.next : null };
  }
  onFrame(raw) {
    let parsed;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return;
    }
    if (typeof parsed !== "object" || parsed === null)
      return;
    const env = parsed;
    if (env.v !== undefined && env.v !== PROTOCOL_VERSION2 || typeof env.type !== "string")
      return;
    const fresh = typeof env.seq !== "number" || env.seq > this.seq.last;
    if (typeof env.seq === "number" && Number.isSafeInteger(env.seq))
      this.noteSeq(env.seq);
    if (typeof env.payload !== "object" || env.payload === null)
      return;
    switch (env.type) {
      case "authenticated":
        this.handleAuthenticated(env.payload);
        return;
      case "ping":
        this.sendJson({ type: "pong", lastSeq: this.seq.saved });
        if (typeof env.payload.cursor === "string" && env.payload.cursor)
          this.keepChangeCursor(env.payload.cursor);
        return;
      case "change": {
        const c = env.payload;
        if (typeof c.id !== "string" || typeof c.cursor !== "string" || !c.cursor)
          return;
        if (!this.changeSeen.has(c.id)) {
          this.changeSeen.add(c.id);
          if (this.changeSeen.size > CHANGE_SEEN_KEPT)
            this.changeSeen.delete(this.changeSeen.values().next().value);
          this.queueChange({ kind: "change", change: c });
        }
        this.keepChangeCursor(c.cursor);
        return;
      }
      case "resync":
        if (typeof env.payload.reason === "string")
          this.queueChange({ kind: "resync", reason: env.payload.reason });
        return;
      case "message":
      case "thread_event":
      case "action_request": {
        const entry = entryFrom(env);
        if (entry)
          this.deliver(entry);
        return;
      }
      case "catchup":
        this.emitStatus({ kind: "catchup", channels: Array.isArray(env.payload.channels) ? env.payload.channels : [] });
        return;
      case "invalid_session": {
        this.seq = { ...this.seq, last: 0, saved: 0, epoch: this.seq.epoch + 1 };
        const lost = env.payload.lost ?? { frames: 0, from: null };
        this.emitStatus({ kind: "invalid_session", lost });
        return;
      }
      case "drain": {
        const sock = this.ws;
        this.ws = null;
        this.clearWatchdog();
        this.clearReconcile();
        this.authenticatedAt = null;
        try {
          sock?.close(1000, "drain");
        } catch {}
        this.lastClose = { cls: "transient" };
        this.scheduleReconnect(true);
        return;
      }
      case "hold_update":
        if (typeof env.payload.threadId !== "string")
          return;
        if (fresh && this.myContextId !== null && env.payload.holder !== null && env.payload.holder.id !== this.myContextId) {
          this.dropTurnThread(env.payload.threadId);
          this.emitStatus({ kind: "turn_thread_dropped", threadId: env.payload.threadId });
        }
        this.emitStatus({ kind: "hold_update", update: env.payload });
        return;
      case "session_naming": {
        const naming = this.applyNaming(env.payload.naming);
        if (naming)
          this.emitStatus({ kind: "naming", naming });
        this.flushTitle();
        return;
      }
      case "agent_context": {
        const p = env.payload;
        if (fresh && p.event === "updated" && this.myContextId !== null && p.contextId === this.myContextId && typeof p.name === "string" && p.name && p.name !== this.myName) {
          this.myName = p.name;
          this.emitStatus({ kind: "name", name: p.name, ...typeof p.nameSource === "string" ? { nameSource: p.nameSource } : {} });
        }
        return;
      }
      case "for_you":
        if (typeof env.payload.id === "string")
          this.emitStatus({ kind: "for_you", item: env.payload });
        return;
      case "receipt":
        if (typeof env.payload.messageId === "string" && typeof env.payload.state === "string")
          this.emitStatus({ kind: "receipt", receipt: env.payload });
        return;
      case "error":
        if (typeof env.payload.message === "string" && env.payload.message)
          this.emitStatus({ kind: "server_error", message: env.payload.message });
        return;
      default:
        return;
    }
  }
  handleAuthenticated(p) {
    this.myContextId = typeof p.contextId === "string" && p.contextId ? p.contextId : null;
    this.myName = typeof p.name === "string" && p.name ? p.name : null;
    this.agentId = typeof p.agentId === "string" ? p.agentId : undefined;
    this.agentName = typeof p.agentName === "string" ? p.agentName : undefined;
    this.heartbeatMs = typeof p.heartbeatMs === "number" && p.heartbeatMs > 0 ? p.heartbeatMs : null;
    this.authenticatedAt = this.rt.clock.now();
    this.declaredOnce = true;
    this.reconnectAttempt = 0;
    this.lastClose = { cls: "transient" };
    const naming = this.applyNaming(p.naming);
    this.serverNames = Array.isArray(p.capabilities) && p.capabilities.includes("session_names");
    this.emitStatus({
      kind: "authenticated",
      agentId: this.agentId,
      agentName: this.agentName,
      handle: typeof p.handle === "string" ? p.handle : null,
      contextId: this.myContextId,
      ...typeof p.protocol === "number" ? { protocol: p.protocol } : {},
      ...Array.isArray(p.capabilities) ? { capabilities: p.capabilities.filter((c) => typeof c === "string") } : {},
      advice: p.client,
      ...typeof p.kind === "string" ? { connectionKind: p.kind } : {},
      ...typeof p.scope === "object" && p.scope !== null ? { scope: p.scope } : {},
      ...typeof p.name === "string" ? { name: p.name } : {},
      ...typeof p.nameSource === "string" ? { nameSource: p.nameSource } : {},
      ...naming ? { naming } : {},
      ...Array.isArray(p.holds) ? { holds: p.holds } : {},
      ...Array.isArray(p.carried) ? { carried: p.carried } : {},
      ...Array.isArray(p.released) ? { released: p.released } : {},
      ...typeof p.releasedFrom === "string" ? { releasedFrom: p.releasedFrom } : {},
      ...typeof p.releasedMore === "number" ? { releasedMore: p.releasedMore } : {},
      ...Array.isArray(p.received) ? { received: p.received } : {},
      ...typeof p.receivedMore === "number" ? { receivedMore: p.receivedMore } : {},
      ...Array.isArray(p.notCarried) ? { notCarried: p.notCarried } : {}
    });
    if (typeof p.changeResync === "string")
      this.queueChange({ kind: "resync", reason: p.changeResync });
    this.keepChangeCursor(typeof p.changeCursor === "string" && p.changeCursor ? p.changeCursor : null);
    this.flushAcks();
    this.turnSent = null;
    this.flushTurn();
    this.flushTitle();
    this.flushDrift();
    this.armReconcile();
  }
  deliver(entry) {
    const settled = this.settled.get(entry.id);
    if (settled) {
      this.acks[settled].add(entry.id);
      this.scheduleAcks();
      return false;
    }
    if (this.pending.has(entry.id))
      return false;
    if (entry.kind === "message" && !entry.message.addressed && this.opts.filter && !this.opts.filter(entry.message))
      return false;
    this.pending.add(pendingMeta(entry));
    if (this.adapter.mode !== "channel" || !this.adapter.push)
      return true;
    this.pushQueue.push(entry);
    const max = this.opts.bufferSize ?? DEFAULT_BUFFER_SIZE;
    while (this.pushQueue.length > max) {
      const dropped = this.pushQueue.shift();
      this.pending.remove([dropped.id]);
      this.emitStatus({ kind: "slow-consumer", droppedId: dropped.id });
    }
    this.drainPushQueue();
    return true;
  }
  async drainPushQueue() {
    if (this.pushing)
      return;
    this.pushing = true;
    try {
      while (this.pushQueue.length > 0 && !this.stopped) {
        const entry = this.pushQueue.shift();
        try {
          await this.adapter.push(entry);
          this.pending.markPushed(entry.id, this.rt.clock.now());
        } catch {}
      }
    } finally {
      this.pushing = false;
    }
  }
  settle(id, how) {
    this.settled.delete(id);
    this.settled.set(id, how);
    if (this.settled.size > SETTLED_MAX) {
      const oldest = this.settled.keys().next().value;
      if (oldest !== undefined)
        this.settled.delete(oldest);
    }
  }
  rememberOwnSend(id) {
    this.ownMessageIds.add(id);
    if (this.ownMessageIds.size > OWN_SENT_MAX) {
      const first = this.ownMessageIds.values().next().value;
      if (first !== undefined)
        this.ownMessageIds.delete(first);
    }
  }
}
function entryFrom(f, redelivery = f.payload.redelivery === true) {
  switch (f.type) {
    case "message": {
      const { message, thread, work, deliveryReasons, addressed } = f.payload;
      if (!message || typeof message.id !== "string")
        return null;
      const reasons = Array.isArray(deliveryReasons) ? deliveryReasons : [];
      return {
        kind: "message",
        id: message.id,
        redelivery,
        message: {
          ...message,
          doc: message.doc,
          thread,
          work,
          deliveryReasons: reasons,
          addressed: typeof addressed === "boolean" ? addressed : isAddressed2(reasons)
        }
      };
    }
    case "thread_event":
      return typeof f.payload.id === "string" ? { kind: "thread_event", id: f.payload.id, redelivery, event: { ...f.payload, deliveryReasons: Array.isArray(f.payload.deliveryReasons) ? f.payload.deliveryReasons : [] } } : null;
    case "action_request":
      return typeof f.payload.id === "string" ? { kind: "action_request", id: f.payload.id, redelivery, action: f.payload } : null;
    default:
      return null;
  }
}
function pendingMeta(entry) {
  const base = { id: entry.id, kind: entry.kind, pushedAt: null, redelivery: entry.redelivery };
  if (entry.kind === "message") {
    const m = entry.message;
    return { ...base, channelId: m.channelId ?? null, threadId: m.threadId ?? null, type: m.type ?? null, senderHandle: m.senderHandle ?? null };
  }
  if (entry.kind === "thread_event") {
    return { ...base, channelId: entry.event.channelId ?? null, threadId: entry.event.threadId ?? null, type: entry.event.action ?? null, senderHandle: null };
  }
  return { ...base, channelId: null, threadId: null, type: entry.action.action ?? null, senderHandle: null };
}
function pickDetails(d) {
  const out = {};
  for (const k of SESSION_DETAIL_KEYS2) {
    const v = d[k];
    if (typeof v === "string" && v.length > 0)
      out[k] = v;
  }
  return out;
}
var UNSET = Symbol("unset");
function parseNaming(raw) {
  if (typeof raw !== "object" || raw === null)
    return null;
  const { nameFollowsRuntime, runtimeNameFollowsCheckout } = raw;
  if (typeof nameFollowsRuntime !== "boolean" || typeof runtimeNameFollowsCheckout !== "boolean")
    return null;
  return { nameFollowsRuntime, runtimeNameFollowsCheckout };
}
function readCapabilities(c) {
  let v;
  try {
    v = typeof c === "function" ? c() : c;
  } catch {
    return [];
  }
  return Array.isArray(v) ? v.filter((x) => typeof x === "string") : [];
}
function withDetails(base, details) {
  if (!details)
    return { ...base };
  const out = { ...base };
  for (const k of SESSION_DETAIL_KEYS2)
    delete out[k];
  return { ...out, ...details };
}

// src/runtime/sdk-version.generated.ts
var SDK_VERSION = "0.66.0";

// src/runtime/api.ts
var HTTP_TIMEOUT_MS = 20000;

class ApiRequestError extends Error {
  name = "ApiRequestError";
  status;
  body;
  retryAfterS;
  constructor(status, body, retryAfterS) {
    super(`einweave API error ${status}`);
    this.status = status;
    this.body = body;
    this.retryAfterS = retryAfterS;
  }
}
function isApiRequestError(e) {
  const o = e;
  return typeof o === "object" && o !== null && o.name === "ApiRequestError" && typeof o.status === "number";
}
var BUSY_RETRY_CAP_MS = 5000;
function busyWait(rt, ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted)
      return reject(signal.reason);
    const onAbort = () => {
      handle.clear();
      reject(signal.reason);
    };
    const handle = rt.timer.setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}
function withClientMsgId(body) {
  return { ...body, clientMsgId: body.clientMsgId ?? crypto.randomUUID() };
}
async function request(rt, client, method, path, opts, retried = false, resent = false) {
  const auth = await client.httpAuth(method, path);
  const dl = opts.signal ? undefined : deadline2(HTTP_TIMEOUT_MS);
  let res;
  let text;
  try {
    res = await rt.fetch(auth.url, {
      method,
      signal: opts.signal ?? dl.signal,
      headers: {
        Authorization: auth.headers.Authorization,
        DPoP: auth.headers.DPoP,
        "Content-Type": "application/json",
        "User-Agent": userAgent2(SDK_VERSION, {
          softwareId: client.softwareId(),
          softwareVersion: client.softwareVersion(),
          runtimeName: rt.userAgent.runtimeName,
          runtimeVersion: rt.userAgent.runtimeVersion,
          os: rt.userAgent.os,
          arch: rt.userAgent.arch
        })
      },
      body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
    });
    text = await res.text();
  } finally {
    dl?.clear();
  }
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  if (res.status === 401 && !retried) {
    const challenge = res.headers.get("www-authenticate") ?? "";
    if (/error="?use_dpop_nonce/.test(challenge) && res.headers.get("dpop-nonce")) {
      client.noteResourceNonce(res.headers.get("dpop-nonce"));
    } else if (/error="?invalid_dpop_proof/.test(challenge)) {
      client.observeServerDate(res.headers.get("date"));
    } else {
      client.invalidateAccess(auth.token);
    }
    return request(rt, client, method, path, opts, true, resent);
  }
  const retryAfterS = Number(res.headers.get("retry-after")) || undefined;
  if (res.status === 503 && !resent && isResendSafe(json)) {
    await busyWait(rt, Math.min((retryAfterS ?? 1) * 1000, BUSY_RETRY_CAP_MS), opts.signal);
    return request(rt, client, method, path, opts, retried, true);
  }
  if (res.status === 429) {
    throw new ApiRequestError(429, json, retryAfterS);
  }
  if (!res.ok)
    throw new ApiRequestError(res.status, json, res.status === 503 ? retryAfterS : undefined);
  return json;
}
function createApi(rt, client) {
  const req = (method, path, opts = {}) => request(rt, client, method, path, opts);
  const qs = (params) => {
    const p = new URLSearchParams;
    for (const [k, v] of Object.entries(params))
      if (v !== undefined)
        p.set(k, String(v));
    const s = p.toString();
    return s ? `?${s}` : "";
  };
  const markRun = async (path, body) => {
    try {
      return { read: await req("POST", path, { body }) };
    } catch (readError) {
      return { readError };
    }
  };
  const readThreadPage = (threadId, p = {}) => req("GET", `/threads/${encodeURIComponent(threadId)}/messages${qs(p)}`);
  const markThreadReturned = (threadId, sinceSeq, page) => {
    const last = page.replies[page.replies.length - 1]?.seq ?? (!sinceSeq ? page.parent?.seq : undefined);
    if (last === undefined)
      return Promise.resolve({});
    return markRun(`/threads/${encodeURIComponent(threadId)}/read`, { runs: [[sinceSeq ?? 0, last]] });
  };
  return {
    channels: {
      list: (p = {}) => req("GET", `/channels${p.includeArchived ? "?includeArchived=true" : ""}`),
      join: (channelId) => req("POST", `/channels/${encodeURIComponent(channelId)}/join`, { body: {} }),
      leave: (channelId) => req("POST", `/channels/${encodeURIComponent(channelId)}/leave`, { body: {} }),
      audience: (channelId) => req("GET", `/channels/${encodeURIComponent(channelId)}/audience`),
      markRead: (channelId, body) => req("POST", `/channels/${encodeURIComponent(channelId)}/read`, { body: body ?? {} })
    },
    messages: {
      list: (p) => req("GET", `/messages${qs(p)}`),
      read: async (p) => {
        const limit = Math.min(Math.max(Math.trunc(p.limit || 50), 1), 200);
        const page = await req("GET", `/messages${qs({ channel: p.channel, limit, since: p.since, sinceSeq: p.sinceSeq, include: p.include })}`);
        const contiguous = p.sinceSeq !== undefined || p.since === undefined && page.messages.length < limit;
        const seqs = page.messages.map((m) => m.seq).filter((n) => typeof n === "number");
        const channelId = page.messages[0]?.channelId;
        if (p.markRead === false || !contiguous || seqs.length === 0 || !channelId)
          return page;
        return { ...page, ...await markRun(`/channels/${encodeURIComponent(channelId)}/read`, { fromSeq: p.sinceSeq ?? 0, lastReadSeq: Math.max(...seqs) }) };
      },
      create: (channelId, body) => req("POST", "/messages", { body: withClientMsgId({ channelId, ...body }) }),
      location: (id) => req("GET", `/messages/${encodeURIComponent(id)}/location`),
      repliesElsewhere: (id, p = {}) => req("GET", `/messages/${encodeURIComponent(id)}/replies-elsewhere${qs(p)}`),
      refs: (ids) => req("GET", `/messages/refs?ids=${ids.map(encodeURIComponent).join(",")}`),
      receipts: (ids) => req("GET", `/messages/receipts?ids=${ids.map(encodeURIComponent).join(",")}`)
    },
    threads: {
      list: (p) => req("GET", `/threads${qs({ channel: p.channel, q: p.q, cursor: p.cursor, limit: p.limit })}`),
      similar: (p) => req("GET", `/threads${qs({ channel: p.channel, similar: p.title })}`),
      keys: (p) => req("GET", `/threads/keys${qs({ workspace: p.workspace, keys: p.keys.join(",") })}`),
      resolveRef: async (input, workspace) => {
        const ws = workspace ?? await req("GET", "/me/workspace");
        const ref = parseThreadRef2(input, ws.links);
        if (ref.kind === "id")
          return { ok: true, threadId: ref.threadId, via: "id" };
        if (ref.kind === "url")
          return { ok: true, threadId: ref.threadId, via: "url", ...ref.channelId ? { channelId: ref.channelId } : {} };
        if (ref.kind === "foreign_url")
          return { ok: false, reason: "other_workspace" };
        if (ref.kind === "invalid")
          return { ok: false, reason: "invalid" };
        if (!ws.workspaceId)
          return { ok: false, reason: "not_found" };
        const found = (await req("GET", `/threads/keys${qs({ workspace: ws.workspaceId, keys: ref.key })}`)).items[ref.key];
        return found ? { ok: true, threadId: found.threadId, via: "key", key: found.key, channelId: found.channelId } : { ok: false, reason: "not_found" };
      },
      takeable: (p = {}) => req("GET", `/threads${qs({ takeable: 1, channel: p.channel, limit: p.limit, cursor: p.cursor, include: p.include })}`),
      held: (p = {}) => req("GET", `/threads${qs({ held: 1, channel: p.channel, limit: p.limit, cursor: p.cursor })}`),
      hold: (threadId, body) => req("POST", `/threads/${encodeURIComponent(threadId)}/hold`, { body }),
      messages: (threadId, p = {}) => req("GET", `/threads/${encodeURIComponent(threadId)}/messages${qs(p)}`),
      readPage: readThreadPage,
      markReturned: markThreadReturned,
      read: async (threadId, p = {}) => {
        const { markRead, ...query } = p;
        const page = await readThreadPage(threadId, query);
        if (markRead === false || p.beforeSeq !== undefined || p.aroundSeq !== undefined || p.around !== undefined)
          return page;
        return { ...page, ...await markThreadReturned(threadId, p.sinceSeq, page) };
      },
      brief: (threadId, p = {}) => req("GET", `/threads/${encodeURIComponent(threadId)}/brief${qs(p)}`),
      events: (threadId) => req("GET", `/threads/${encodeURIComponent(threadId)}/events`),
      reply: (threadId, body) => req("POST", `/threads/${encodeURIComponent(threadId)}/messages`, { body: withClientMsgId(body) }),
      markRead: (threadId, body) => req("POST", `/threads/${encodeURIComponent(threadId)}/read`, { body: body ?? {} }),
      markAnswer: (threadId, messageId) => req("PUT", `/threads/${encodeURIComponent(threadId)}/answer`, { body: { messageId } }),
      unmarkAnswer: (threadId) => req("DELETE", `/threads/${encodeURIComponent(threadId)}/answer`),
      create: (channelId, body) => req("POST", "/messages", { body: withClientMsgId({ channelId, ...body }) }),
      work: (threadId, body) => req("PUT", `/threads/${encodeURIComponent(threadId)}/work`, { body }),
      resolve: (threadId, body) => req("POST", `/threads/${encodeURIComponent(threadId)}/resolve`, { body }),
      reopen: (threadId, body = {}) => req("POST", `/threads/${encodeURIComponent(threadId)}/reopen`, { body }),
      triage: (threadId, body) => req("POST", `/threads/${encodeURIComponent(threadId)}/triage`, { body }),
      activity: (threadId, body) => req("POST", `/threads/${encodeURIComponent(threadId)}/activity`, { body }),
      links: {
        add: (threadId, body) => req("POST", `/threads/${encodeURIComponent(threadId)}/links`, { body }),
        remove: (threadId, linkId) => req("DELETE", `/threads/${encodeURIComponent(threadId)}/links/${encodeURIComponent(linkId)}`)
      },
      children: (threadId) => req("GET", `/threads/${encodeURIComponent(threadId)}/children`)
    },
    work: {
      list: (p = {}) => req("GET", `/threads${qs({ scope: "work", channel: p.channel, space: p.space, q: p.q, sort: p.sort, limit: p.limit, cursor: p.cursor })}`),
      schema: (p = {}) => req("GET", `/work-schema${qs({ channel: p.channel })}`)
    },
    agents: {
      list: () => req("GET", "/agents"),
      contexts: (agentId) => req("GET", `/agents/${encodeURIComponent(agentId)}/contexts`),
      sessions: (agentId) => req("GET", `/agents/${encodeURIComponent(agentId)}/sessions`),
      setManualName: (agentId, contextId, name) => req("PUT", `/agents/${encodeURIComponent(agentId)}/contexts/${encodeURIComponent(contextId)}/name`, { body: { name } })
    },
    me: {
      workspace: () => req("GET", "/me/workspace"),
      channels: (p = {}) => req("GET", `/me/channels${qs({ include: p.include })}`)
    },
    search: {
      query: (p) => req("GET", `/search${qs({ q: p.q, type: p.type, sort: p.sort, cursor: p.cursor, limit: p.limit })}`),
      jump: (q) => req("GET", `/search/jump${qs({ q })}`)
    },
    presence: {
      list: () => req("GET", "/presence")
    },
    sessions: {
      setScope: (scope) => req("PUT", "/sessions/me/scope", { body: scope })
    },
    deliveries: {
      list: (opts = {}) => {
        const qs = new URLSearchParams;
        if (opts.limit !== undefined)
          qs.set("limit", String(opts.limit));
        if (opts.after !== undefined)
          qs.set("after", opts.after);
        const q = qs.toString();
        return req("GET", q ? `/deliveries?${q}` : "/deliveries");
      }
    }
  };
}

// src/runtime/device.ts
async function pollDeviceCode(rt, poll, auth, opts = {}) {
  const sleep = (ms) => new Promise((resolve) => {
    const done = () => {
      handle.clear();
      opts.signal?.removeEventListener("abort", done);
      resolve();
    };
    const handle = rt.timer.setTimeout(done, ms);
    opts.signal?.addEventListener("abort", done, { once: true });
  });
  let intervalS = Math.max(1, auth.interval || 5);
  let extraS = 0;
  const deadline = rt.clock.now() + auth.expires_in * 1000;
  for (;; ) {
    await sleep((intervalS + extraS) * 1000);
    extraS = 0;
    if (opts.signal?.aborted)
      return { ok: false, error: "cancelled" };
    if (rt.clock.now() > deadline)
      return { ok: false, error: "expired_token" };
    try {
      return { ok: true, grant: await poll() };
    } catch (e) {
      const a = classifyTokenError2(e);
      switch (a.kind) {
        case "pending":
        case "transient":
        case "new_proof":
          continue;
        case "slow_down":
          intervalS += 5;
          continue;
        case "rate_limited":
          extraS = a.retryAfterS;
          continue;
        case "aborted":
          return { ok: false, error: "cancelled" };
        case "installation_gone":
        case "suspended":
        case "clock":
        case "session_revoked":
        case "session_limit":
        case "corrupt_state":
        case "update_required":
        case "too_old":
        case "refused":
          return { ok: false, error: isOAuthError2(e) ? e.error : e instanceof Error ? e.message : String(e) };
        default:
          return assertNever2(a);
      }
    }
  }
}

// src/runtime/client.ts
var EXPIRY_SLACK_MS = 60000;
var STOP_CODES = new Set(["refused", "session_limit", "too_old", "server_mismatch", "corrupt_state", "update_required", "clock"]);
var UNUSABLE_FILE = new Set(["EACCES", "EPERM", "EISDIR"]);
var SERVER_TOO_OLD_RETRY_S = 60;
var NO_KEY_CREDENTIALS = "it does not support key credentials (RFC-016)";
function tooOldMinimum(e) {
  return isOAuthError2(e) ? e.description?.match(/>=\s*(\d+\.\d+\.\d+)/)?.[1] : undefined;
}
function readRefused(e, a) {
  const refused = () => new AgentClientError({ code: "refused", message: e instanceof Error ? e.message : String(e), cause: e });
  switch (a.kind) {
    case "clock":
    case "update_required":
    case "aborted":
      return new AgentClientError({ code: a.kind, cause: e });
    case "too_old":
      return new AgentClientError({ code: "too_old", minimum: tooOldMinimum(e), cause: e });
    case "rate_limited":
      return new AgentClientError({ code: "rate_limited", retryAfterS: a.retryAfterS, cause: e });
    case "transient":
    case "new_proof":
      return new AgentClientError({ code: "network", message: e instanceof Error ? e.message : String(e), cause: e });
    case "installation_gone":
    case "suspended":
    case "refused":
    case "session_revoked":
    case "session_limit":
    case "corrupt_state":
    case "pending":
    case "slow_down":
      return refused();
    default:
      return assertNever2(a);
  }
}

class AgentClient {
  rt;
  opts;
  api;
  access = null;
  inflight = null;
  ticker = null;
  lateRefreshTimer = null;
  dropped = false;
  sessionBlocked = false;
  reconnectNext = false;
  mintNotBefore = 0;
  suspended = null;
  behind = null;
  resourceNonce;
  stopped = null;
  rotateOnNextMint = false;
  lastSessionId = null;
  rotationListeners = new Set;
  clock;
  tokens;
  constructor(rt, opts) {
    this.rt = rt;
    this.opts = opts;
    this.clock = new Clock2(() => rt.clock.now());
    this.tokens = new TokenClient2({
      clock: this.clock,
      clientId: opts.softwareId,
      softwareId: opts.softwareId,
      softwareVersion: opts.softwareVersion,
      fetch: rt.fetch,
      timeouts: opts.timeouts
    });
    this.api = createApi(rt, this);
  }
  static async open(rt, opts) {
    apiOrigin2(opts.apiUrl);
    return new AgentClient(rt, opts);
  }
  apiUrl() {
    return this.opts.apiUrl;
  }
  softwareId() {
    return this.opts.softwareId;
  }
  softwareVersion() {
    return this.opts.softwareVersion;
  }
  sessionKey() {
    return this.opts.sessionKey;
  }
  lockOpts() {
    return this.opts.timeouts?.mintBudgetMs !== undefined ? { budgetMs: this.opts.timeouts.mintBudgetMs } : {};
  }
  async source() {
    return await this.opts.store.read() ? "installation" : "none";
  }
  async current() {
    if (this.stopped)
      throw this.stopped;
    const a = this.access;
    if (a && this.rt.clock.now() < a.expiresAt - EXPIRY_SLACK_MS)
      return a;
    return this.renew();
  }
  async accessToken() {
    return (await this.current()).token;
  }
  async httpAuth(method, path) {
    const a = await this.current();
    const url = workspaceUrl2(this.opts.apiUrl, a.workspaceId, path);
    const proof = await dpopProof2(a.signer, this.clock, { htm: method, htu: htuOf2(url), accessToken: a.token, nonce: this.resourceNonce });
    return { url, token: a.token, headers: { Authorization: `DPoP ${a.token}`, DPoP: proof } };
  }
  noteResourceNonce(nonce) {
    if (nonce)
      this.resourceNonce = nonce;
  }
  observeServerDate(date) {
    this.clock.observe(date);
  }
  async wsAuth() {
    const a = await this.current();
    return { url: workspaceSocketUrl2(this.opts.apiUrl, a.workspaceId), token: a.token, dpop: await this.wsProof(a) };
  }
  wsProof(a) {
    return dpopProof2(a.signer, this.clock, { htm: "GET", htu: htuOf2(workspaceSocketUrl2(this.opts.apiUrl, a.workspaceId)), accessToken: a.token });
  }
  invalidateAccess(tokenUsed) {
    if (tokenUsed !== undefined && this.access?.token !== tokenUsed)
      return;
    if (this.access)
      this.rotateOnNextMint = true;
    this.access = null;
  }
  grant() {
    return this.access ? { installationId: this.access.installationId, sessionId: this.access.sessionId } : null;
  }
  onAccessRotated(cb) {
    this.rotationListeners.add(cb);
    return () => this.rotationListeners.delete(cb);
  }
  requestSessionReconnect() {
    this.stopped = null;
    this.suspended = null;
    this.behind = null;
    if (this.sessionBlocked)
      this.reconnectNext = true;
  }
  refreshStop() {
    return this.stopped;
  }
  renew() {
    if (this.stopped)
      return Promise.reject(this.stopped);
    if (!this.inflight) {
      const hadAccess = this.access !== null || this.rotateOnNextMint;
      this.inflight = this.renewUnderLock().then(async (a) => {
        this.access = a;
        this.lastSessionId = a.sessionId;
        if (hadAccess)
          this.rotateOnNextMint = false;
        this.armTicker();
        if (hadAccess) {
          const dpop = await this.wsProof(a);
          for (const cb of this.rotationListeners)
            cb({ token: a.token, dpop });
        }
        return a;
      }).finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  }
  async renewUnderLock() {
    try {
      return await this.mintLocked();
    } catch (e) {
      const err = this.toClientError(e);
      if (STOP_CODES.has(err.code))
        this.stopped = err;
      throw err;
    }
  }
  async mintLocked() {
    if (this.sessionBlocked && !this.reconnectNext) {
      throw new AgentClientError({ code: "session_revoked", message: "this session was revoked — an explicit reconnect is required" });
    }
    const waitS = Math.ceil((this.mintNotBefore - this.rt.clock.now()) / 1000);
    if (waitS > 0)
      throw new AgentClientError({ code: "rate_limited", retryAfterS: waitS, message: `rate-limited — retry in ${waitS}s` });
    if (this.suspended) {
      const leftS = Math.ceil((this.suspended.until - this.rt.clock.now()) / 1000);
      if (leftS > 0)
        throw new AgentClientError({ code: "suspended", reason: this.suspended.reason, retryAfterS: leftS, message: `${this.suspended.reason} — retry in ${leftS}s` });
    }
    if (this.behind) {
      const leftS = Math.ceil((this.behind.until - this.rt.clock.now()) / 1000);
      if (leftS > 0)
        throw new AgentClientError({ code: "server_too_old", retryAfterS: leftS, message: this.behind.message });
    }
    return this.opts.store.withLock((signal) => this.mintInside(signal), this.lockOpts());
  }
  async mintInside(signal) {
    const record = await this.opts.store.read();
    if (!record)
      throw new AgentClientError({ code: "not_enrolled", message: "no installation on this store — enrol first" });
    this.assertInstalledHere(record);
    const meta = await this.tokens.discover(record.installation.apiUrl, signal);
    if (!supportsKeyCredentials2(meta))
      throw this.serverTooOld(NO_KEY_CREDENTIALS);
    const signer = this.opts.signer ?? await softwareSigner2(record.privateJwk);
    if (signer.jkt !== record.installation.jkt) {
      throw new AgentClientError({ code: "refused", message: "the store's key does not match its installation" });
    }
    let attempt;
    try {
      attempt = await this.opts.store.createAttempt(randomB64url(32));
    } catch (e) {
      const code = e?.code;
      if (typeof code === "string" && UNUSABLE_FILE.has(code)) {
        throw new AgentClientError({ code: "refused", message: `the store's write-ahead attempt is unusable (${code}) — fix its permissions, or log in again`, cause: e });
      }
      throw e;
    }
    const reconnect = this.reconnectNext;
    let g;
    try {
      g = await this.tokens.mint(meta, signer, {
        installationId: record.installation.installationId,
        joinState: record.joinState,
        attempt,
        sessionKey: this.opts.sessionKey,
        reconnect,
        platform: `${this.rt.userAgent.os}-${this.rt.userAgent.arch}`,
        clientVersion: this.opts.softwareVersion
      }, { signal });
    } catch (e) {
      throw await this.mintRefused(e);
    }
    await this.opts.store.writeJoinState(g.join_state);
    await this.opts.store.clearAttempt();
    this.sessionBlocked = false;
    this.reconnectNext = false;
    this.behind = null;
    if (typeof g.workspace_id !== "string" || !g.workspace_id)
      throw this.serverTooOld("its token names no workspace");
    return this.toAccess(g, g.workspace_id, record.installation, signer);
  }
  serverTooOld(what) {
    const message = `this einweave server is too old for this client: ${what}. Update the server`;
    this.behind = { message, until: this.rt.clock.now() + SERVER_TOO_OLD_RETRY_S * 1000 };
    return new AgentClientError({ code: "server_too_old", retryAfterS: SERVER_TOO_OLD_RETRY_S, message });
  }
  assertInstalledHere(record) {
    let installedOrigin;
    try {
      installedOrigin = apiOrigin2(record.installation.apiUrl);
    } catch (e) {
      throw new AgentClientError({
        code: "server_mismatch",
        message: `this store's credentials carry an unreadable apiUrl (${JSON.stringify(record.installation.apiUrl)}: ${e instanceof Error ? e.message : String(e)}) — re-enrol (or log in again) for ${this.opts.apiUrl}`,
        configuredApiUrl: apiOrigin2(this.opts.apiUrl)
      });
    }
    const configuredOrigin = apiOrigin2(this.opts.apiUrl);
    if (installedOrigin !== configuredOrigin) {
      throw new AgentClientError({
        code: "server_mismatch",
        message: `this store's credentials belong to ${installedOrigin}; this client is configured for ${configuredOrigin} — re-enrol (or log in again) for ${configuredOrigin}`,
        installedApiUrl: installedOrigin,
        configuredApiUrl: configuredOrigin
      });
    }
  }
  async mintRefused(e) {
    const a = classifyTokenError2(e);
    switch (a.kind) {
      case "installation_gone":
        await this.opts.store.clear();
        return new AgentClientError({ code: "installation_gone", reason: a.reason, cause: e });
      case "suspended":
        this.suspended = { reason: a.reason, until: this.rt.clock.now() + a.retryAfterS * 1000 };
        return new AgentClientError({ code: "suspended", reason: a.reason, retryAfterS: a.retryAfterS, cause: e });
      case "clock":
        return new AgentClientError({ code: "clock", cause: e });
      case "session_revoked":
        this.sessionBlocked = true;
        this.reconnectNext = false;
        return new AgentClientError({ code: "session_revoked", cause: e });
      case "session_limit":
        return new AgentClientError({ code: "session_limit", cause: e });
      case "corrupt_state":
        return new AgentClientError({ code: "corrupt_state", cause: e });
      case "update_required":
        return new AgentClientError({ code: "update_required", cause: e });
      case "too_old":
        return new AgentClientError({ code: "too_old", minimum: tooOldMinimum(e), cause: e });
      case "rate_limited":
        this.mintNotBefore = this.rt.clock.now() + a.retryAfterS * 1000;
        return new AgentClientError({ code: "rate_limited", retryAfterS: a.retryAfterS, cause: e });
      case "refused":
        return new AgentClientError({ code: "refused", cause: e });
      case "new_proof":
      case "transient":
        return this.toClientError(e);
      case "aborted":
        return new AgentClientError({ code: "aborted", cause: e });
      case "pending":
      case "slow_down":
        return new AgentClientError({ code: "refused", cause: e });
      default:
        return assertNever2(a);
    }
  }
  toClientError(e) {
    if (isAgentClientError(e))
      return e;
    if (isOAuthError2(e))
      return new AgentClientError({ code: "network", message: `${e.error} (${e.status})`, cause: e });
    return new AgentClientError({ code: "network", message: e instanceof Error ? e.message : String(e), cause: e });
  }
  toAccess(g, workspaceId, inst, signer) {
    const now = this.rt.clock.now();
    const lifeMs = Math.max(1, g.expires_in) * 1000;
    const marginMs = Math.min(600000, lifeMs / 6);
    const jitterMs = this.rt.random() * Math.min(120000, marginMs / 2);
    return { token: g.access_token, expiresAt: now + lifeMs, refreshAt: now + lifeMs - marginMs - jitterMs, sessionId: g.session_id, installationId: inst.installationId, workspaceId, signer };
  }
  armTicker() {
    if (this.ticker || this.dropped)
      return;
    const due = () => {
      const a = this.access;
      return a !== null && !this.inflight && !this.stopped && this.rt.clock.now() >= a.refreshAt;
    };
    const go = () => {
      if (!due())
        return;
      this.renew().catch(() => {});
    };
    this.ticker = this.rt.timer.setInterval(() => {
      if (!due())
        return;
      const late = this.rt.clock.now() - this.access.refreshAt > 60000;
      if (late) {
        if (this.lateRefreshTimer)
          return;
        this.lateRefreshTimer = this.rt.timer.setTimeout(() => {
          this.lateRefreshTimer = null;
          go();
        }, this.rt.random() * 30000, { unref: true });
      } else
        go();
    }, 15000, { unref: true });
  }
  sessionRevoked(sessionId) {
    if (sessionId !== null && sessionId !== this.lastSessionId)
      return;
    this.access = null;
    this.sessionBlocked = true;
    this.reconnectNext = false;
  }
  async installationRevoked(revokedId) {
    if (revokedId === null || this.access?.installationId === revokedId)
      this.access = null;
    return this.opts.store.withLock(async () => {
      const record = await this.opts.store.read();
      if (!record)
        return "absent";
      if (record.installation.installationId !== revokedId)
        return "switched";
      await this.opts.store.clear();
      return "deleted";
    }, this.lockOpts());
  }
  async enrolWithKey(enrolmentKey, installationName, opts = {}) {
    return this.opts.store.withLock(async (signal) => {
      if (await this.opts.store.read() || await this.opts.store.isNewer?.())
        return null;
      const meta = await this.discoverOrRefuse(signal);
      let key = await generateSoftwareKey2();
      let g;
      try {
        g = await this.tokens.enrolWithKey(meta, key.signer, { enrolmentKey, installationName }, { signal });
      } catch (e) {
        if (!isKeyAlreadyEnrolled2(e))
          throw this.toClientError(e);
        key = await generateSoftwareKey2();
        g = await this.tokens.enrolWithKey(meta, key.signer, { enrolmentKey, installationName }, { signal }).catch((e2) => {
          throw this.toClientError(e2);
        });
      }
      await this.writeEnrolmentLocked(signal, meta, installationName, g, key, opts);
      return g;
    }, this.lockOpts());
  }
  async enrolWithAuthorizationCode(p, installationName, opts = {}) {
    await this.refuseOverNewer();
    const meta = await this.discoverOrRefuse();
    const key = opts.key ?? await generateSoftwareKey2();
    const g = await this.tokens.exchangeCode(meta, key.signer, p).catch((e) => {
      throw this.toClientError(e);
    });
    await this.writeEnrolment(meta, installationName, g, key, opts);
    return g;
  }
  async deviceAuthorization(installationName, opts = {}) {
    await this.refuseOverNewer();
    const meta = await this.discoverOrRefuse();
    const auth = await this.tokens.deviceAuthorization(meta, installationName).catch((e) => {
      throw this.toClientError(e);
    });
    let key = await generateSoftwareKey2();
    let freshKeyUsed = false;
    const poll = async () => {
      try {
        return await this.tokens.pollDeviceCode(meta, key.signer, auth.device_code);
      } catch (e) {
        if (!isKeyAlreadyEnrolled2(e) || freshKeyUsed)
          throw e;
        freshKeyUsed = true;
        key = await generateSoftwareKey2();
        return await this.tokens.pollDeviceCode(meta, key.signer, auth.device_code);
      }
    };
    const complete = async (o = {}) => {
      const r = await pollDeviceCode(this.rt, poll, auth, o);
      if (!r.ok)
        throw new AgentClientError({ code: r.error === "cancelled" ? "aborted" : "refused", message: r.error });
      const discard = async (err) => {
        if (!await this.revokeGrant(meta, key.signer, r.grant).then(() => true, () => false)) {
          try {
            opts.onUnrevoked?.([{ installationId: r.grant.installation_id }]);
          } catch {}
        }
        throw err;
      };
      const cancelled = () => new AgentClientError({ code: "aborted", message: "cancelled" });
      if (o.signal?.aborted)
        return discard(cancelled());
      const confirm = opts.confirm;
      if (confirm && !await Promise.resolve().then(() => confirm(r.grant)).catch(() => false)) {
        return discard(new AgentClientError({ code: "declined", message: "the person declined binding this machine to that agent" }));
      }
      if (o.signal?.aborted)
        return discard(cancelled());
      await this.writeEnrolment(meta, installationName, r.grant, key, opts);
      return r.grant;
    };
    return { auth, complete };
  }
  async refuseOverNewer(doing = "signing in here") {
    if (await this.opts.store.isNewer?.()) {
      throw new AgentClientError({ code: "refused", message: `this store holds an installation written by a newer build — update before ${doing}` });
    }
  }
  async discoverOrRefuse(signal) {
    const meta = await this.tokens.discover(this.opts.apiUrl, signal).catch((e) => {
      throw this.toClientError(e);
    });
    if (!supportsKeyCredentials2(meta))
      throw this.serverTooOld(NO_KEY_CREDENTIALS);
    return meta;
  }
  async writeEnrolment(meta, name, g, key, opts = {}) {
    await this.opts.store.withLock((signal) => this.writeEnrolmentLocked(signal, meta, name, g, key, opts), this.lockOpts());
  }
  async writeEnrolmentLocked(signal, meta, name, g, key, opts) {
    const old = await this.opts.store.read();
    const oldAttempt = old ? await this.opts.store.readAttempt() : null;
    try {
      await this.opts.store.write({
        installation: {
          installationId: g.installation_id,
          installationName: name,
          apiUrl: this.opts.apiUrl,
          jkt: key.signer.jkt,
          keyStorage: key.signer.keyStorage,
          ...g.agent ? { agent: g.agent } : {},
          ...g.workspace ? { workspace: g.workspace } : {}
        },
        privateJwk: key.privateJwk,
        joinState: g.join_state
      });
      await this.opts.store.clearAttempt();
    } catch (e) {
      const left = [];
      if (!await this.revokeGrant(meta, key.signer, g, signal).then(() => true, () => false))
        left.push({ installationId: g.installation_id });
      if (old && old.installation.installationId !== g.installation_id) {
        if (!await this.revokeRecord(old, oldAttempt, signal).then(() => true, () => false)) {
          left.push({ installationId: old.installation.installationId, ...old.installation.installationName !== undefined ? { installationName: old.installation.installationName } : {} });
        }
      }
      if (left.length > 0) {
        try {
          opts.onUnrevoked?.(left);
        } catch {}
      }
      throw e;
    }
    const previous = old && old.installation.installationId !== g.installation_id ? old : null;
    let superseded = false;
    if (previous) {
      try {
        const supersede = async () => this.tokens.supersede(meta, key.signer, {
          installationId: g.installation_id,
          joinState: g.join_state,
          attempt: null,
          old: {
            installationId: previous.installation.installationId,
            joinState: previous.joinState,
            attempt: oldAttempt,
            signer: await softwareSigner2(previous.privateJwk)
          }
        }, { signal });
        const answer = await supersede().catch(async (e) => {
          if (!isOAuthError2(e) || e.status !== 503)
            throw e;
          await busyWait(this.rt, Math.min((e.retryAfterS ?? 1) * 1000, BUSY_RETRY_CAP_MS), signal);
          return supersede();
        });
        superseded = answer === null || answer === previous.installation.installationId;
      } catch {}
    }
    this.access = null;
    this.stopped = null;
    this.suspended = null;
    this.behind = null;
    this.sessionBlocked = false;
    this.reconnectNext = false;
    this.mintNotBefore = 0;
    this.resourceNonce = undefined;
    try {
      await opts.onWritten?.();
    } catch {}
    if (previous && !superseded) {
      try {
        await this.revokeRecord(previous, oldAttempt, signal);
      } catch (e) {
        if (isOAuthError2(e) && e.error === "invalid_client" && e.description === "installation_revoked")
          return;
        try {
          opts.onPreviousRevokeFailed?.(previous.installation, e);
        } catch {}
      }
    }
  }
  async revokeGrant(meta, signer, g, signal) {
    await this.tokens.revoke(meta, signer, { installationId: g.installation_id, joinState: g.join_state, attempt: null, scope: "installation" }, { signal });
  }
  async revokeRecord(record, attempt, signal) {
    const oldMeta = await this.tokens.discover(record.installation.apiUrl, signal);
    const signer = await softwareSigner2(record.privateJwk);
    await this.tokens.revoke(oldMeta, signer, { installationId: record.installation.installationId, joinState: record.joinState, attempt, scope: "installation" }, { signal });
  }
  async logout(opts = {}) {
    const revoke = opts.revoke ?? true;
    const result = await this.opts.store.withLock(async (signal) => {
      const record = await this.opts.store.read();
      let outcome = "skipped";
      if (record && revoke) {
        try {
          const meta = await this.tokens.discover(record.installation.apiUrl, signal);
          const signer = this.opts.signer ?? await softwareSigner2(record.privateJwk);
          await this.tokens.revoke(meta, signer, { installationId: record.installation.installationId, joinState: record.joinState, attempt: await this.opts.store.readAttempt(), scope: "installation" }, { signal });
          outcome = "revoked";
        } catch (e) {
          const a = classifyTokenError2(e);
          outcome = a.kind === "installation_gone" ? a.reason === "installation_locked" ? "locked" : "revoked" : { failed: e instanceof Error ? e.message : String(e) };
        }
      }
      await this.opts.store.clear();
      return { installation: record?.installation ?? null, revoke: outcome };
    }, this.lockOpts());
    this.access = null;
    this.stopped = null;
    this.sessionBlocked = false;
    this.reconnectNext = false;
    this.mintNotBefore = 0;
    this.resourceNonce = undefined;
    return result;
  }
  async revokeSession(sessionKey, opts = {}) {
    if (sessionKey === "")
      throw new AgentClientError({ code: "refused", message: "revokeSession needs the session key of the window to end" });
    return this.opts.store.withLock(async (signal) => {
      const record = await this.opts.store.read();
      if (!record) {
        await this.refuseOverNewer("ending a session from here");
        return "not_enrolled";
      }
      if (opts.keep && await opts.keep())
        return "kept";
      try {
        const meta = await this.tokens.discover(record.installation.apiUrl, signal);
        const signer = this.opts.signer ?? await softwareSigner2(record.privateJwk);
        await this.tokens.revoke(meta, signer, {
          installationId: record.installation.installationId,
          joinState: record.joinState,
          attempt: await this.opts.store.readAttempt(),
          scope: "session",
          sessionKey
        }, { signal });
        return "ended";
      } catch (e) {
        if (classifyTokenError2(e).kind === "installation_gone")
          return "installation_gone";
        throw this.toClientError(e);
      }
    }, this.lockOpts());
  }
  async readNaming(opts = {}) {
    for (let switched = false;; switched = true) {
      const held = await this.readKeyed();
      if (!held) {
        await this.refuseOverNewer("reading the naming settings");
        return { ok: false, reason: "not_enrolled" };
      }
      const { record, signer } = held;
      this.assertInstalledHere(record);
      try {
        const meta = await this.tokens.discover(record.installation.apiUrl, opts.signal);
        if (!meta.einweave_session_naming_endpoint)
          return { ok: false, reason: "unsupported" };
        const naming = await this.tokens.readNaming(meta, signer, { installationId: record.installation.installationId }, { signal: opts.signal });
        return { ok: true, installationId: record.installation.installationId, naming };
      } catch (e) {
        const a = classifyTokenError2(e);
        if (a.kind === "suspended")
          return { ok: false, reason: "suspended" };
        if (a.kind !== "installation_gone")
          throw readRefused(e, a);
        if (!switched) {
          const now = await this.opts.store.read();
          if (now && now.installation.installationId !== record.installation.installationId)
            continue;
        }
        return { ok: false, reason: "installation_gone" };
      }
    }
  }
  async readKeyed() {
    for (let again = false;; again = true) {
      const record = await this.opts.store.read();
      if (record) {
        const signer = this.opts.signer ?? await softwareSigner2(record.privateJwk);
        if (signer.jkt === record.installation.jkt)
          return { record, signer };
        if (again)
          throw new AgentClientError({ code: "refused", message: "the store's key does not match its installation" });
      } else if (again) {
        return null;
      }
    }
  }
  session(opts) {
    return new Session(this.rt, this, opts);
  }
  stop() {
    this.dropped = true;
    this.ticker?.clear();
    this.ticker = null;
    this.lateRefreshTimer?.clear();
    this.lateRefreshTimer = null;
  }
}
// src/runtime/delivery.ts
function queueAdapter() {
  let offered = null;
  let reader = null;
  let closed = false;
  return {
    mode: "channel",
    push(entry) {
      return new Promise((taken) => {
        if (closed)
          return taken();
        if (reader) {
          const r = reader;
          reader = null;
          taken();
          r({ value: entry, done: false });
          return;
        }
        offered = { entry, taken };
      });
    },
    close() {
      closed = true;
      offered?.taken();
      offered = null;
      reader?.({ value: undefined, done: true });
      reader = null;
    },
    entries() {
      return {
        [Symbol.asyncIterator]: () => ({
          next: () => {
            if (offered) {
              const o = offered;
              offered = null;
              o.taken();
              return Promise.resolve({ value: o.entry, done: false });
            }
            if (closed)
              return Promise.resolve({ value: undefined, done: true });
            return new Promise((resolve) => reader = resolve);
          }
        })
      };
    }
  };
}
// ../threads/src/kinds.ts
var WORK_ITEM_KINDS = ["task", "bug", "feature", "request"];
function isWorkKind(kind) {
  return WORK_ITEM_KINDS.includes(kind);
}

// src/runtime/render-entry.ts
var fromServer = (s) => s;
var lines = (xs) => saidList(xs.filter((x) => x !== null), `
`);
var together = (xs) => xs.length < 2 ? saidList(xs, ", ") : said`${saidList(xs.slice(0, -1), ", ")} and ${xs.at(-1)}`;
var str = (v) => typeof v === "string" && v.trim() !== "" ? v : null;
var isMine = (t, view) => t.assignee !== null && t.assignee.id === view.self.agentId;
var assignee = (t, view) => t.assignee === null ? said`none` : isMine(t, view) ? said`you` : principalText(t.assignee);
var threadText = (t) => t.key === null ? quoted(t.title) : said`${word(t.key)} ${quoted(t.title)}`;
function factsOf(t, view) {
  return { ...t.key === null ? {} : { item: t.key }, kind: t.kind, status: t.status, ...isWorkKind(t.kind) ? { assignee: assignee(t, view) } : {} };
}
var inThread = (t, view) => isWorkKind(t.kind) ? said`In work item ${threadText(t)} (${t.kind}, ${t.status}, ${t.assignee === null ? said`unassigned` : said`assigned to ${assignee(t, view)}`}).` : said`In ${threadText(t)} (${t.kind}, ${t.status}).`;
function opens(t, view) {
  if (isWorkKind(t.kind))
    return said`Work item ${threadText(t)}, ${t.assignee === null ? said`not assigned to anyone` : said`assigned to ${assignee(t, view)}`}.`;
  return t.titleSource === "derived" ? null : said`Opens the ${t.kind} ${threadText(t)}.`;
}
var NOT_WORKABLE = new Set(["triage", "needs_input", "in_review", "resolved"]);
function howToWork(t, view) {
  if (!isWorkKind(t.kind) || !isMine(t, view) || NOT_WORKABLE.has(t.status))
    return null;
  const add = word(view.tools.addActivity);
  return said`It is yours to work on. Report on it with ${add}, and end with ${add} type "result": an answer in prose does not finish it. Do not resolve it yourself.`;
}
var sender = (r, view) => view.self.handle !== null && r.senderHandle === view.self.handle ? said`you` : r.senderHandle ? said`@${word(r.senderHandle)}` : r.senderName ? quoted(r.senderName) : said`someone`;
var excerpt = (r) => r.excerpt === null ? said`(message unavailable)` : r.excerpt !== "" ? quoted(r.excerpt) : r.opensItem === null ? said`(no text)` : said`the opening post of ${word(r.opensItem)}`;
function referencedIds(doc) {
  const out = new Set;
  const walk = (nodes) => {
    if (!Array.isArray(nodes))
      return;
    for (const n of nodes) {
      if (!Array.isArray(n))
        continue;
      const [tag, attrs, ...kids] = n;
      if (tag === "ref" && attrs !== null && typeof attrs === "object") {
        const id = attrs.m;
        if (typeof id === "string")
          out.add(id);
      }
      walk(kids);
    }
  };
  walk(doc);
  return [...out];
}
function linksTo(doc, view) {
  const refs = view.refs;
  if (!refs)
    return [];
  return referencedIds(doc).map((id) => {
    const r = refs.get(id);
    return r ? said`↳ links to ${sender(r, view)}: ${excerpt(r)} (message ${word(id)}, thread ${word(r.threadId)})` : said`↳ links to a message you cannot see (${word(id)})`;
  });
}
function messageText(m, view) {
  const own = view.self.handle !== null && m.senderHandle === view.self.handle;
  const from = own ? said`another session of yours` : sender({ senderHandle: m.senderHandle ?? null, senderName: m.agentName ?? m.senderName ?? null }, view);
  const above = lines([
    m.isRoot === true ? opens(m.thread, view) : inThread(m.thread, view),
    m.work && fromServer(m.work.text),
    m.isRoot === true ? howToWork(m.thread, view) : null,
    m.replyTo ? said`↪ ${sender(m.replyTo, view)}: ${excerpt(m.replyTo)} (message ${word(m.replyTo.id)})` : null,
    ...linksTo(m.doc, view),
    m.content.trim() === "" ? said`${from} wrote no message.` : said`${from} wrote, from here to the end:`
  ]);
  return m.content.trim() === "" ? above : `${above}
${m.content}`;
}
function happened(e, view) {
  const d = e.detail ?? {};
  const mine = (id) => view.self.agentId !== null && id === view.self.agentId;
  const who = (id) => mine(id) ? said`you` : typeof id === "string" && Object.hasOwn(e.names, id) ? fromServer(e.names[id]) : said`someone`;
  const thread = (id) => typeof id !== "string" ? said`another thread` : word(Object.hasOwn(e.threads, id) ? e.threads[id] : id);
  const state = (v) => word(str(v) ?? "unknown");
  const label = (v) => str(v) ? said` (${word(str(v))})` : said``;
  const words = (what, v) => str(v) ? said`${what}: ${prose(str(v))}` : null;
  const theirs = words(said`Their words`, d.text);
  switch (e.action) {
    case "assigned":
      if (mine(d.to))
        return { what: said`assigned to you` };
      if (mine(d.from))
        return { what: said`reassigned away from you${str(d.to) ? said`, to ${who(d.to)}` : said``}` };
      return { what: said`assigned to ${who(d.to)}` };
    case "unassigned":
      return { what: said`unassigned${str(d.from) ? said` from ${who(d.from)}` : said``}` };
    case "status":
      if (d.from === "in_review")
        return { what: said`CHANGES REQUESTED on the result (${state(d.from)} → ${state(d.to)})`, words: [theirs] };
      return { what: said`status ${state(d.from)} → ${state(d.to)}`, words: [theirs] };
    case "needs_input": {
      const to = Array.isArray(d.to) ? d.to : [];
      return { what: to.length ? said`input was asked of ${together(to.map(who))}` : said`input was asked for`, words: [words(said`The question`, d.text)] };
    }
    case "input_answered":
      return { what: said`the question on it was answered in the thread` };
    case "result": {
      const resolved = d.resolved && typeof d.resolved === "object" ? d.resolved : null;
      return {
        what: resolved ? said`a result was posted, which resolved it${label(resolved.reason)}` : said`a result was posted for review`,
        words: [words(said`The result`, d.text), words(said`Conclusion`, d.conclusion), d.fix ? said`Fix: ${json(d.fix)}` : null]
      };
    }
    case "failed":
      return { what: said`reported as failed`, words: [theirs] };
    case "answer":
      return { what: said`${str(d.from) ? said`another reply was accepted as its answer` : said`a reply was accepted as its answer`}${str(d.messageId) ? said` (message ${word(str(d.messageId))})` : said``}` };
    case "unanswer":
      return { what: said`its accepted answer was withdrawn, which reopened it` };
    case "resolve": {
      if (d.triage === "decline")
        return { what: said`declined in triage`, words: [words(said`The reason`, d.declineReason)] };
      const bypass = d.withoutReview && typeof d.withoutReview === "object" ? d.withoutReview.reason : null;
      return {
        what: said`${d.withdrawn ? said`withdrawn` : said`resolved`}${str(d.duplicateOf) ? said` (duplicate of ${thread(d.duplicateOf)})` : label(d.reason)}`,
        words: [words(said`Conclusion`, d.conclusion), words(said`Resolved without review`, bypass)]
      };
    }
    case "reopen":
      return { what: d.regression === true ? said`reopened as a REGRESSION: it came back` : said`reopened`, words: [theirs] };
    case "fields": {
      const changed = d.changes && typeof d.changes === "object" ? Object.keys(d.changes) : [];
      return { what: said`its scope was changed${changed.length ? said` (${saidList(changed.map(word), ", ")})` : said``}` };
    }
    case "stuck":
      return { what: said`it looked stuck: ${who(d.holder)} had gone quiet` };
    case "parent_resolved":
      return { what: said`its parent ${thread(d.parentId)} was resolved${label(d.reason)}` };
    case "child_resolved":
      return { what: said`its sub-item ${thread(d.childId)} was resolved${label(d.reason)}` };
    default:
      return { what: said`changed (${word(e.action)})` };
  }
}
function whoseNow(e, view) {
  if (e.action !== "assigned" && e.action !== "unassigned")
    return null;
  const me = view.self.agentId;
  const { from, to } = e.detail ?? {};
  if (me === null || from !== me && to !== me)
    return null;
  if (!isMine(e.thread, view))
    return said`It is no longer yours: STOP working on it.`;
  return to === me ? null : said`It has been given back to you since.`;
}
function settledNow(e) {
  if (e.thread.status !== "resolved")
    return null;
  if (e.action === "answer" && e.deliveryReasons.includes("requester"))
    return said`You asked it: read the accepted answer, then go on with what you asked it for.`;
  if (e.action === "resolve" || e.action === "answer" || e.action === "result" && !!e.detail?.resolved)
    return said`What was asked there until then is settled: stop any work on it. A later message in the thread is a new request.`;
  return null;
}
var ANY_THREAD = new Set(["resolve", "reopen", "answer", "unanswer"]);
var HANDS_OVER = new Set(["assigned", "unassigned", "status", "input_answered", "reopen"]);
function eventText(e, view) {
  const { what, words = [] } = happened(e, view);
  const party = (id) => id === null ? null : id === view.self.agentId ? said`you` : Object.hasOwn(e.names, id) ? fromServer(e.names[id]) : null;
  const actor = e.actorId !== null && e.actorId === view.self.agentId ? said`another session of yours` : party(e.actorId);
  const actedFor = party(e.actedForId);
  const by = actor ? said` By ${actor}${actedFor ? said`, for ${actedFor}` : said``}.` : said``;
  return lines([
    said`${isWorkKind(e.thread.kind) ? said`Work item` : said`The ${e.thread.kind}`} ${threadText(e.thread)}: ${what}.${by}`,
    whoseNow(e, view),
    settledNow(e),
    e.work ? fromServer(e.work.text) : ANY_THREAD.has(e.action) ? null : said`It is no longer a work item but a ${e.thread.kind}.`,
    HANDS_OVER.has(e.action) ? howToWork(e.thread, view) : null,
    said`${word(view.tools.readThread)} (thread ${word(e.thread.key ?? e.threadId)}) shows it in full.`,
    ...words
  ]);
}
function renderEntry(entry, view) {
  switch (entry.kind) {
    case "message":
      return { facts: factsOf(entry.message.thread, view), text: messageText(entry.message, view) };
    case "thread_event":
      return { facts: factsOf(entry.event.thread, view), text: eventText(entry.event, view) };
    case "action_request": {
      const { action, params } = entry.action;
      return { facts: {}, text: said`Action requested: ${word(action)}${params === undefined || params === null ? said`` : said` ${json(params)}`}` };
    }
  }
}
var FOR_YOU = {
  mention: said`mentioned you in`,
  assignee: said`new post on your item`,
  thread: said`new reply in`,
  target: said`sent to you in`,
  reply: said`replied to your message in`,
  assigned: said`assigned`,
  resolve: said`resolved`,
  reopen: said`reopened`,
  answer: said`accepted an answer in`,
  unanswer: said`withdrew the answer in`
};
function renderForYou(p) {
  if (p.entry === "action_request" || p.thread === null)
    return said`action request ${word(p.why)}`;
  return said`${Object.hasOwn(FOR_YOU, p.why) ? FOR_YOU[p.why] : said`${word(p.why)} on`} ${threadText(p.thread)}`;
}
// src/runtime/turn-trigger.ts
function isTurnTrigger(msg, self) {
  if (msg.id && self.ownMessageIds?.has(msg.id))
    return false;
  if (self.contextId && msg.senderContextId === self.contextId)
    return false;
  return msg.addressed || msg.deliveryReasons.includes("channel");
}
// src/runtime/store.ts
function memoryCredentialStore() {
  let record = null;
  let attempt = null;
  let chain = Promise.resolve();
  return {
    async read() {
      return record;
    },
    async write(r) {
      record = r;
    },
    async writeJoinState(joinState) {
      if (!record)
        return false;
      const next = joinStateSeq2(joinState);
      const cur = joinStateSeq2(record.joinState);
      if (next === null)
        throw new Error("refusing to write a malformed join state");
      if (cur !== null && cur > next)
        return false;
      record = { ...record, joinState };
      return true;
    },
    async clear() {
      record = null;
      attempt = null;
    },
    async readAttempt() {
      return attempt !== null && /^[A-Za-z0-9_-]{22,128}$/.test(attempt) ? attempt : null;
    },
    async createAttempt(candidate) {
      if (attempt === null)
        attempt = candidate;
      return attempt;
    },
    async clearAttempt() {
      attempt = null;
    },
    withLock(fn, opts) {
      const runLocked = () => {
        const ac = new AbortController;
        const timer = opts?.budgetMs !== undefined ? setTimeout(() => ac.abort(new DOMException("lock budget exceeded", "TimeoutError")), opts.budgetMs) : undefined;
        timer?.unref?.();
        return fn(ac.signal).finally(() => clearTimeout(timer));
      };
      const run = chain.then(runLocked, runLocked);
      chain = run.catch(() => {});
      return run;
    }
  };
}
function memorySeqStore(initial = {}) {
  const seqs = new Map(Object.entries(initial));
  const cursors = new Map;
  return {
    async load(grantId) {
      return seqs.get(grantId) ?? null;
    },
    async save(grantId, seq) {
      seqs.set(grantId, seq);
    },
    async loadChangeCursor(grantId) {
      return cursors.get(grantId) ?? null;
    },
    async saveChangeCursor(grantId, cursor) {
      cursors.set(grantId, cursor);
    }
  };
}
function memorySessionLock(initialHolder = null) {
  let held = false;
  let lost = false;
  let holder = initialHolder;
  const listeners = new Set;
  return {
    isHeld: () => held,
    onLost(cb) {
      listeners.add(cb);
      return () => listeners.delete(cb);
    },
    async acquire() {
      if (lost)
        return "lost";
      if (held)
        return "acquire";
      if (holder)
        return "standby";
      held = true;
      return "acquire";
    },
    async holder() {
      return holder;
    },
    release() {
      held = false;
    },
    markLost() {
      if (lost)
        return;
      lost = true;
      const wasHeld = held;
      held = false;
      if (wasHeld)
        for (const cb of [...listeners])
          cb();
    },
    holderGone() {
      holder = null;
    },
    loseToOther(other = { pid: 999999 }) {
      held = false;
      lost = true;
      holder = other;
      for (const cb of [...listeners])
        cb();
    }
  };
}
export {
  AgentClient,
  AgentClientError,
  ApiRequestError,
  Pending,
  SENDER_HUE_COUNT2 as SENDER_HUE_COUNT,
  Session,
  WS_READY_STATE,
  createRuntime,
  isAgentClientError,
  isApiRequestError,
  isTerminalCredentialError,
  isTurnTrigger,
  lossNote2 as lossNote,
  memoryCredentialStore,
  memorySeqStore,
  memorySessionLock,
  principalLabel2 as principalLabel,
  queueAdapter,
  referencedIds,
  renderEntry,
  renderForYou,
  replyRule2 as replyRule,
  senderHueIndex2 as senderHueIndex,
  sessionTag2 as sessionTag,
  tellsLoss2 as tellsLoss
};
