// Pure helpers for ws_load.js. This module imports nothing from k6, so
// `node --test tests/performance/ws_load/helpers/core.test.mjs` runs it without a
// stand, a browser or the k6 binary.

export const MARKER_PREFIX = "UEWSLOAD";
export const SENDER = 0;

const RUN_ID_PATTERN = /^[A-Za-z0-9_-]{1,32}$/;
const HEX_32 = /^[0-9a-f]{32}$/;
const RESUME_TOKEN_PATTERN = /"resume_token"\s*:\s*"([^"]+)"/;

// The rule of scripts/loadtest/targets.py: only the local stand is ever loaded.
const OCTET = "(?:25[0-5]|2[0-4][0-9]|1[0-9][0-9]|[1-9]?[0-9])";
const LOCAL_URL = new RegExp(
  `^([a-z]+)://(?:localhost|127(?:\\.${OCTET}){3}|\\[::1\\])(?::([0-9]{1,5}))?(?:[/?][^\\s@\\\\#]*)?$`,
);

export function assertLocalUrl(url, schemes, name) {
  const match = LOCAL_URL.exec(String(url));
  const port = Number((match && match[2]) || 80);
  if (!match || !schemes.includes(match[1]) || port < 1 || port > 65535) {
    throw new Error(
      `${name} must be a ${schemes.join("/")} URL of the local stand (localhost, 127.0.0.0/8 or [::1], without user info)`,
    );
  }
  return url;
}

export function assertRunId(runId) {
  if (typeof runId !== "string" || !RUN_ID_PATTERN.test(runId)) {
    throw new Error(
      "run id must be 1-32 characters of letters, digits, _ or -",
    );
  }
  return runId;
}

// Marker layout: UEWSLOAD|<run>|<room>|<seq>|<sentAtMs>|
// The trailing separator lets the receiver stop at the end of the marker, so
// padding after it never changes the parsed numbers.
export function buildMarker(runId, room, seq, sentAtMs) {
  assertRunId(runId);
  return `${MARKER_PREFIX}|${runId}|${room}|${seq}|${sentAtMs}|`;
}

export function buildContent(runId, room, seq, sentAtMs, bytes) {
  const marker = buildMarker(runId, room, seq, sentAtMs);
  if (bytes < marker.length) {
    throw new Error(
      `message of ${bytes} bytes cannot hold a ${marker.length} byte marker`,
    );
  }
  return marker + "x".repeat(bytes - marker.length);
}

export function parseMarker(text, runId, room) {
  assertRunId(runId);
  const needle = `${MARKER_PREFIX}|${runId}|${room}|`;
  const start = String(text).indexOf(needle);
  if (start < 0) return null;
  const tail = String(text)
    .slice(start + needle.length, start + needle.length + 48)
    .split("|");
  if (tail.length < 3) return null;
  const seq = Number(tail[0]);
  const sentAt = Number(tail[1]);
  if (!Number.isSafeInteger(seq) || seq < 0 || !Number.isSafeInteger(sentAt))
    return null;
  if (!/^\d+$/.test(tail[0]) || !/^\d+$/.test(tail[1])) return null;
  return { seq, sentAt };
}

export function extractResumeToken(text) {
  const match = RESUME_TOKEN_PATTERN.exec(String(text));
  return match ? match[1] : null;
}

export function randomHex32(random = Math.random) {
  let out = "";
  for (let i = 0; i < 32; i += 1) {
    out += Math.floor(random() * 16).toString(16);
  }
  return out;
}

// Same shape as frontend/src/hooks/useChatWebSocket.ts joinFrame.
export function joinFrame(room, nonce, resumeToken) {
  if (!HEX_32.test(nonce))
    throw new Error("admission nonce must be 32 lowercase hex characters");
  const frame = { type: "join", room };
  if (resumeToken) frame.resume_token = resumeToken;
  frame.payload = { admission_nonce: nonce };
  return JSON.stringify(frame);
}

export function heartbeatFrame(nonce) {
  if (!HEX_32.test(nonce))
    throw new Error("heartbeat nonce must be 32 lowercase hex characters");
  return JSON.stringify({ type: "heartbeat_ping", nonce });
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

export function isRoomAdmitted(text, room, nonce) {
  const frame = parseJson(String(text));
  return (
    !!frame &&
    frame.type === "room_admitted" &&
    frame.room === room &&
    frame.nonce === nonce
  );
}

export function isHeartbeatPong(text, nonce) {
  const frame = parseJson(String(text));
  return !!frame && frame.type === "heartbeat_pong" && frame.nonce === nonce;
}

// Full-jitter exponential backoff, as frontend calculateReconnectDelay.
export function fullJitterDelayMs(attempt, random, baseMs, maxMs) {
  const ceiling = Math.min(baseMs * 2 ** attempt, maxMs);
  return Math.floor(random() * ceiling);
}

// Tracks the sequence numbers one receiver saw in one room. The sender uses a
// contiguous sequence (a failed send repeats the same number), so a hole below
// the highest number is a lost message and a repeat is a duplicate delivery.
export class DeliveryLedger {
  constructor() {
    this.seen = new Set();
    this.highest = -1;
    this.duplicates = 0;
  }

  record(seq) {
    if (this.seen.has(seq)) {
      this.duplicates += 1;
      return "duplicate";
    }
    this.seen.add(seq);
    if (seq > this.highest) this.highest = seq;
    return "new";
  }

  get unique() {
    return this.seen.size;
  }

  get gaps() {
    return this.highest + 1 - this.seen.size;
  }
}

// Virtual user (1-based) to room member. Member 0 sends; the receivers follow
// in the order healthy, slow, revoked. scripts/loadtest/profiles.py
// cohort_of_member implements the same mapping; slot_cases.json pins both.
export function assignSlot(vu, topology) {
  const membersPerRoom = topology.receivers_per_room + 1;
  const index = vu - 1;
  const room = Math.floor(index / membersPerRoom);
  const member = index % membersPerRoom;
  if (index < 0 || room >= topology.rooms) return null;
  let cohort = "sender";
  if (member > 0) {
    const healthy = topology.healthy_receivers_per_room;
    if (member <= healthy) cohort = "healthy";
    else if (member <= healthy + topology.slow_per_room) cohort = "slow";
    else cohort = "revoked";
  }
  return { room, member, cohort };
}

// Offsets sender phases so rooms do not all post in the same millisecond.
export function senderPhaseMs(room, rooms, intervalMs) {
  return Math.floor((room * intervalMs) / rooms);
}

// Delay before a client starts connecting, spread over the storm window.
export function connectDelayMs(vu, vus, spreadMs) {
  if (spreadMs <= 0 || vus <= 1) return 0;
  return Math.floor(((vu - 1) * spreadMs) / vus);
}

export function thresholdExpression(rule) {
  return `${rule.stat}${rule.op}${rule.value}`;
}

// k6 thresholds come from the same rules the report evaluates. Only rules on
// k6 metrics are expressible; derived.* and probe.* rules belong to the report.
export function buildThresholds(rules) {
  const thresholds = {};
  for (const rule of rules) {
    if (!rule.metric.startsWith("ws_load_")) continue;
    if (!thresholds[rule.metric]) thresholds[rule.metric] = [];
    thresholds[rule.metric].push(thresholdExpression(rule));
  }
  return thresholds;
}

export function buildOptions(config) {
  const maxDurationMs =
    config.timeline_ms.end_ms + config.k6_graceful_stop_s * 1000;
  return {
    // Excluding url keeps ticket-bearing WebSocket URLs out of metric tags.
    systemTags: ["status", "method", "name", "group", "check", "scenario"],
    summaryTrendStats: ["min", "med", "p(90)", "p(95)", "p(99)", "max", "avg"],
    // A redirect could lead the run away from the local stand.
    maxRedirects: 0,
    scenarios: {
      [config.scenario]: {
        executor: "per-vu-iterations",
        vus: config.topology.connections,
        iterations: 1,
        maxDuration: `${Math.ceil(maxDurationMs / 1000)}s`,
        gracefulStop: `${config.k6_graceful_stop_s}s`,
      },
    },
    thresholds: buildThresholds(config.rules),
  };
}
