import http from "k6/http";
import ws from "k6/ws";
import exec from "k6/execution";
import { sleep } from "k6";
import { SharedArray } from "k6/data";
import { Counter, Trend } from "k6/metrics";

import * as core from "./helpers/core.js";

/* global __ENV:readonly, open:readonly */

// WebSocket hub and chat-path load scenarios: connect storm, steady fan-out,
// slow consumers, reconnect after a hub restart, session revocation under load.
//
// Run it through scripts/loadtest/run_scenario.sh, which resolves
// tests/performance/ws_load/profiles.json into WS_LOAD_CONFIG, seeds the
// synthetic fixture, samples the hub metrics and stops cleanly. Calling
// `k6 run` by hand needs the variables below.
//
// Required environment:
//   WS_LOAD_CONFIG                         absolute path of the resolved scenario JSON
//   WS_LOAD_FIXTURE                        absolute path of the seeded rooms JSON (private)
//   WS_LOAD_SUMMARY                        absolute path the summary JSON is written to
//   API_BASE_URL, WS_URL                   the isolated stack, as in ws_hub_mvp_load_test.js
//   WS_LOAD_COMPOSE_PROJECT                ue-wsload-<label>, the disposable Compose project
//   WS_LOAD_DISPOSABLE_TARGET_CONFIRMATION I_UNDERSTAND_SYNTHETIC_DATA
//   WS_LOAD_SOURCE_IPS                     comma-separated, matching --local-ips, when the
//                                          profile needs more than one source IP
//
// Both URLs must name the local stand (core.assertLocalUrl) and no redirect is
// followed. k6 takes a proxy from its environment but never for a loopback host.
//
// Safety: the script never deletes data, never prints tokens, ticket URLs or
// response bodies, and only runs against a disposable Compose project. Messages
// it creates disappear with that project. The only non-metric log line is the
// fixed WS_LOAD_STARTED marker the runner waits for.

const CONFIG_PATH = __ENV.WS_LOAD_CONFIG || "";
const FIXTURE_PATH = __ENV.WS_LOAD_FIXTURE || "";
const SUMMARY_PATH = __ENV.WS_LOAD_SUMMARY || "";

const config = CONFIG_PATH ? JSON.parse(open(CONFIG_PATH)) : null;
const rooms = new SharedArray("ws-load-rooms", () =>
  FIXTURE_PATH ? JSON.parse(open(FIXTURE_PATH)).rooms : [],
);

const counters = {};
for (const name of [
  "ticket_requests",
  "ticket_errors",
  "connect_attempts",
  "connect_ok",
  "connect_errors",
  "upgrade_429",
  "unexpected_closes",
  "messages_sent",
  "send_failures",
  "deliveries",
  "duplicate_deliveries",
  "sequence_gaps",
  "slow_frames",
  "slow_closed",
  "reconnect_attempts",
  "reconnect_ok",
  "reconnect_gave_up",
  "revoke_calls",
  "revoke_errors",
  "revoked_still_open",
  "post_revocation_frames",
  "revoked_reconnect_accepted",
  "fixture_errors",
]) {
  counters[name] = new Counter(`ws_load_${name}`);
}
const trends = {};
for (const name of [
  "ticket_ms",
  "connect_ms",
  "send_ms",
  "delivery_ms",
  "heartbeat_rtt_ms",
  "reconnect_ms",
  "revoke_close_ms",
]) {
  trends[name] = new Trend(`ws_load_${name}`, true);
}

export const options = config ? core.buildOptions(config) : {};

const TICK_MS = 100;
const POST_REVOCATION_GRACE_MS = 2000;
const REVOKE_DEADLINE_MS = 10000;

function fail(message) {
  // Never include fixture values, tokens, response bodies or ticket URLs.
  throw new Error(`WS load preflight failed: ${message}`);
}

export function setup() {
  if (!config) fail("WS_LOAD_CONFIG is required");
  const runId = config.run_id;
  core.assertRunId(runId);
  if (!__ENV.API_BASE_URL || !__ENV.WS_URL) {
    fail("API_BASE_URL and WS_URL must point at the isolated test stack");
  }
  core.assertLocalUrl(__ENV.API_BASE_URL, ["http", "https"], "API_BASE_URL");
  core.assertLocalUrl(__ENV.WS_URL, ["ws", "wss"], "WS_URL");
  if (
    !/^ue-wsload-[a-z0-9_-]{1,32}$/.test(__ENV.WS_LOAD_COMPOSE_PROJECT || "")
  ) {
    fail(
      "WS_LOAD_COMPOSE_PROJECT must name a disposable ue-wsload-<label> Compose project",
    );
  }
  if (
    __ENV.WS_LOAD_DISPOSABLE_TARGET_CONFIRMATION !==
    "I_UNDERSTAND_SYNTHETIC_DATA"
  ) {
    fail("explicit disposable-target confirmation is required");
  }
  const ips = (__ENV.WS_LOAD_SOURCE_IPS || "")
    .split(",")
    .map((value) => value.trim())
    .filter(Boolean);
  if (config.source_ips > 1 && new Set(ips).size < config.source_ips) {
    fail(
      `WS_LOAD_SOURCE_IPS must list at least ${config.source_ips} distinct addresses`,
    );
  }
  const members = config.topology.members_per_room;
  if (rooms.length !== config.topology.rooms)
    fail("fixture room count does not match the profile");
  const users = new Set();
  const tokens = new Set();
  for (const room of rooms) {
    if (
      !room ||
      typeof room.chat_id !== "string" ||
      room.members.length !== members
    ) {
      fail("fixture room shape does not match the profile");
    }
    for (const member of room.members) {
      if (
        typeof member.user_id !== "string" ||
        typeof member.access_token !== "string"
      ) {
        fail("fixture members need a user id and an access token");
      }
      users.add(member.user_id);
      tokens.add(member.access_token);
    }
  }
  if (
    users.size !== config.topology.connections ||
    tokens.size !== users.size
  ) {
    fail(
      "fixture users and tokens must be unique and match the connection count",
    );
  }
  return { runId };
}

function apiUrl(path) {
  return `${__ENV.API_BASE_URL.replace(/\/$/, "")}${path}`;
}

// The backend binds a session to the User-Agent of its login and revokes it on a
// change outside development and testing; scripts/loadtest/seed.py logs in with
// this same value.
const CLIENT_USER_AGENT = "ue-wsload/1";

function bearer(ctx, extra) {
  return {
    headers: Object.assign(
      {
        Authorization: `Bearer ${ctx.member.access_token}`,
        "User-Agent": CLIENT_USER_AGENT,
      },
      extra || {},
    ),
    jar: ctx.jar,
  };
}

function requestTicket(ctx) {
  counters.ticket_requests.add(1);
  try {
    const params = bearer(ctx);
    params.tags = { name: "ws-load-ticket" };
    const response = http.post(apiUrl("/ws/ticket"), null, params);
    trends.ticket_ms.add(response.timings.duration);
    if (response.status === 201) {
      const ticket = response.json("ticket");
      if (typeof ticket === "string" && ticket.length > 0)
        return { ticket, status: 201 };
    }
    return { ticket: null, status: response.status };
  } catch {
    return { ticket: null, status: 0 };
  }
}

function sendMessage(ctx, seq, now) {
  const content = core.buildContent(
    ctx.runId,
    ctx.slot.room,
    seq,
    now,
    config.traffic.message_bytes,
  );
  const params = bearer(ctx, {
    "Idempotency-Key": `wl-${ctx.runId}-${ctx.slot.room}-${seq}`,
  });
  params.tags = { name: "ws-load-send" };
  try {
    // The chat send route reads form fields, so the object body is form-encoded.
    const response = http.post(
      apiUrl(`/api/v1/chats/${ctx.room.chat_id}/messages`),
      { content },
      params,
    );
    trends.send_ms.add(response.timings.duration);
    if (response.status === 200 || response.status === 201) {
      counters.messages_sent.add(1);
      return true;
    }
  } catch {
    // Keep the failure a value-only counter.
  }
  counters.send_failures.add(1);
  return false;
}

function callLogout(ctx) {
  counters.revoke_calls.add(1);
  const params = bearer(ctx);
  params.tags = { name: "ws-load-logout" };
  try {
    const response = http.post(apiUrl("/api/v1/auth/logout"), null, params);
    return response.status === 200;
  } catch {
    return false;
  }
}

function senderTick(ctx, now) {
  if (ctx.slot.cohort !== "sender") return;
  const startAt = ctx.t0 + config.timeline_ms.send_start_ms;
  const endAt = ctx.t0 + config.timeline_ms.send_end_ms;
  const interval = config.traffic.message_interval_ms;
  if (ctx.nextSendAt === null) {
    ctx.nextSendAt =
      startAt +
      core.senderPhaseMs(ctx.slot.room, config.topology.rooms, interval);
  }
  if (now < ctx.nextSendAt || now >= endAt) return;
  if (sendMessage(ctx, ctx.seq, now)) ctx.seq += 1;
  ctx.nextSendAt += interval;
  // A slow REST call must not trigger a burst; resume at the normal pace.
  if (ctx.nextSendAt < now - interval) ctx.nextSendAt = now + interval;
}

function revokeTick(ctx, socket, now) {
  if (ctx.slot.cohort !== "revoked") return;
  if (!ctx.revokeAttempted && now >= ctx.t0 + config.timeline_ms.revoke_at_ms) {
    ctx.revokeAttempted = true;
    // Stamp before the request: the close event is delivered only after this
    // blocking call returns, so the measured time includes the sign-out itself.
    ctx.revokeCalledAt = Date.now();
    if (!callLogout(ctx)) {
      counters.revoke_errors.add(1);
      ctx.revokeCalledAt = null;
    }
  }
  if (
    ctx.revokeCalledAt !== null &&
    !ctx.revokeDeadlineHandled &&
    now >= ctx.revokeCalledAt + REVOKE_DEADLINE_MS
  ) {
    ctx.revokeDeadlineHandled = true;
    counters.revoked_still_open.add(1);
    ctx.endingByUs = true;
    socket.close();
  }
}

function heartbeatTick(ctx, socket, now) {
  if (now < ctx.nextHeartbeatAt) return;
  ctx.nextHeartbeatAt = now + config.heartbeat_interval_ms;
  ctx.heartbeat = { nonce: core.randomHex32(), at: now };
  socket.send(core.heartbeatFrame(ctx.heartbeat.nonce));
}

function onAdmitted(ctx, now) {
  ctx.admitted = true;
  ctx.reconnectAttempt = 0;
  if (ctx.outageStartedAt !== null) {
    trends.reconnect_ms.add(now - ctx.outageStartedAt);
    counters.reconnect_ok.add(1);
    ctx.outageStartedAt = null;
    return;
  }
  if (!ctx.everAdmitted) {
    counters.connect_ok.add(1);
    trends.connect_ms.add(now - ctx.attemptStartedAt);
  }
  ctx.everAdmitted = true;
}

function onChatFrame(ctx, text, now) {
  const marker = core.parseMarker(text, ctx.runId, ctx.slot.room);
  if (!marker) return false;
  const token = core.extractResumeToken(text);
  if (token) ctx.lastResume = token;
  const cohort = ctx.slot.cohort;
  if (cohort === "healthy") {
    if (ctx.ledger.record(marker.seq) === "duplicate") {
      counters.duplicate_deliveries.add(1);
      return true;
    }
    counters.deliveries.add(1);
    if (marker.sentAt >= ctx.t0 + config.timeline_ms.warmup_end_ms) {
      trends.delivery_ms.add(now - marker.sentAt);
    }
  } else if (cohort === "slow") {
    counters.slow_frames.add(1);
    // Stop reading: the event loop of this virtual user is parked, so the
    // socket's receive buffer fills and ws-hub sees a slow consumer.
    sleep(config.timeline_ms.slow_delay_ms / 1000);
  }
  return true;
}

function onFrame(ctx, text) {
  const now = Date.now();
  if (
    ctx.revokeCalledAt !== null &&
    now >= ctx.revokeCalledAt + POST_REVOCATION_GRACE_MS &&
    ctx.slot.cohort === "revoked"
  ) {
    counters.post_revocation_frames.add(1);
    return;
  }
  if (!ctx.admitted && core.isRoomAdmitted(text, ctx.room.chat_id, ctx.nonce)) {
    onAdmitted(ctx, now);
    return;
  }
  if (ctx.heartbeat && core.isHeartbeatPong(text, ctx.heartbeat.nonce)) {
    trends.heartbeat_rtt_ms.add(now - ctx.heartbeat.at);
    ctx.heartbeat = null;
    return;
  }
  onChatFrame(ctx, text, now);
}

function onClose(ctx) {
  ctx.closedAt = Date.now();
  if (ctx.endingByUs) return;
  const cohort = ctx.slot.cohort;
  if (cohort === "slow") {
    counters.slow_closed.add(1);
    return;
  }
  if (cohort === "revoked" && ctx.revokeCalledAt !== null) {
    trends.revoke_close_ms.add(ctx.closedAt - ctx.revokeCalledAt);
    ctx.revokedClosed = true;
    return;
  }
  if (config.kind === "restart") {
    if (ctx.outageStartedAt === null) ctx.outageStartedAt = ctx.closedAt;
    return;
  }
  counters.unexpected_closes.add(1);
}

function connectOnce(ctx) {
  ctx.attemptStartedAt = Date.now();
  ctx.admitted = false;
  ctx.nonce = core.randomHex32();
  counters.connect_attempts.add(1);
  const ticket = requestTicket(ctx);
  if (!ticket.ticket) {
    counters.ticket_errors.add(1);
    counters.connect_errors.add(1);
    return false;
  }
  const url = `${__ENV.WS_URL.replace(/\/$/, "")}/ws?ticket=${encodeURIComponent(ticket.ticket)}`;
  const endAt = ctx.t0 + config.timeline_ms.end_ms;
  let response = null;
  try {
    response = ws.connect(
      url,
      { tags: { name: "ws-load-upgrade" } },
      (socket) => {
        socket.on("open", () => {
          socket.send(
            core.joinFrame(ctx.room.chat_id, ctx.nonce, ctx.lastResume),
          );
          ctx.nextHeartbeatAt = Date.now() + config.heartbeat_interval_ms;
          socket.setInterval(() => {
            const now = Date.now();
            if (now >= endAt) {
              ctx.endingByUs = true;
              socket.close();
              return;
            }
            senderTick(ctx, now);
            revokeTick(ctx, socket, now);
            heartbeatTick(ctx, socket, now);
          }, TICK_MS);
        });
        socket.on("message", (frame) => onFrame(ctx, String(frame)));
        socket.on("close", () => onClose(ctx));
      },
    );
  } catch {
    response = null;
  }
  const status = response ? response.status : 0;
  if (status === 101 && ctx.admitted) return true;
  if (status === 429) counters.upgrade_429.add(1);
  if (!ctx.everAdmitted && !ctx.admitted) counters.connect_errors.add(1);
  return status === 101;
}

function waitWithTicks(ctx, untilMs) {
  while (Date.now() < untilMs) {
    senderTick(ctx, Date.now());
    sleep(Math.min(TICK_MS, Math.max(untilMs - Date.now(), 0)) / 1000);
  }
}

function runReconnecting(ctx) {
  const behaviour = config.client_behaviour;
  const endAt = ctx.t0 + config.timeline_ms.end_ms;
  while (Date.now() < endAt && !ctx.endingByUs) {
    connectOnce(ctx);
    if (ctx.endingByUs || Date.now() >= endAt) break;
    if (ctx.outageStartedAt === null)
      ctx.outageStartedAt = ctx.closedAt || Date.now();
    if (ctx.reconnectAttempt >= behaviour.reconnect_max_attempts) {
      counters.reconnect_gave_up.add(1);
      return;
    }
    const delay = core.fullJitterDelayMs(
      ctx.reconnectAttempt,
      Math.random,
      behaviour.reconnect_base_delay_ms,
      behaviour.reconnect_max_delay_ms,
    );
    ctx.reconnectAttempt += 1;
    counters.reconnect_attempts.add(1);
    waitWithTicks(ctx, Math.min(Date.now() + delay, endAt));
  }
}

function newContext(data, slot) {
  const room = rooms[slot.room];
  return {
    runId: data.runId,
    slot,
    room,
    member: room.members[slot.member],
    jar: new http.CookieJar(),
    t0: exec.scenario.startTime,
    ledger: new core.DeliveryLedger(),
    seq: 0,
    nextSendAt: null,
    nextHeartbeatAt: 0,
    heartbeat: null,
    lastResume: null,
    admitted: false,
    everAdmitted: false,
    nonce: "",
    attemptStartedAt: 0,
    outageStartedAt: null,
    reconnectAttempt: 0,
    closedAt: 0,
    endingByUs: false,
    revokeAttempted: false,
    revokeCalledAt: null,
    revokeDeadlineHandled: false,
    revokedClosed: false,
  };
}

export default function (data) {
  const vu = exec.vu.idInTest;
  const slot = core.assignSlot(vu, config.topology);
  if (!slot || !rooms[slot.room]) {
    counters.fixture_errors.add(1);
    return;
  }
  if (vu === 1) console.log("WS_LOAD_STARTED");
  const ctx = newContext(data, slot);
  const delay = core.connectDelayMs(
    vu,
    config.topology.connections,
    config.timeline_ms.connect_spread_ms,
  );
  sleep(delay / 1000);
  if (config.kind === "restart") {
    runReconnecting(ctx);
  } else {
    connectOnce(ctx);
  }
  if (ctx.slot.cohort === "healthy" && ctx.ledger.gaps > 0)
    counters.sequence_gaps.add(ctx.ledger.gaps);
  if (ctx.slot.cohort === "revoked" && ctx.revokedClosed) {
    // The revoked token must no longer obtain a ticket.
    if (requestTicket(ctx).status === 201)
      counters.revoked_reconnect_accepted.add(1);
  }
}

const SUMMARY_BUILTINS = [
  "http_req_duration",
  "http_req_failed",
  "iterations",
  "vus_max",
];

export function handleSummary(data) {
  const metrics = {};
  for (const [name, metric] of Object.entries(data.metrics)) {
    if (name.startsWith("ws_load_") || SUMMARY_BUILTINS.includes(name)) {
      metrics[name] = { type: metric.type, values: metric.values };
    }
  }
  const summary = {
    schema_version: 1,
    scenario: config ? config.scenario : null,
    profile: config ? config.profile : null,
    run_id: config ? config.run_id : null,
    duration_ms: data.state ? data.state.testRunDurationMs : null,
    metrics,
  };
  const output = {};
  if (SUMMARY_PATH) output[SUMMARY_PATH] = JSON.stringify(summary);
  output.stdout = `ws_load summary written (${Object.keys(metrics).length} metrics)\n`;
  return output;
}
