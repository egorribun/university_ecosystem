// Runs ws_load.js against stand-ins for k6/http, k6/ws and the metrics classes.
// Time is a counter that sleep() and the test advance, so a 3-minute scenario
// takes milliseconds. Run: node --test "tests/performance/ws_load/helpers/*.test.mjs"
import assert from "node:assert/strict";
import { register } from "node:module";
import test from "node:test";

import * as core from "./core.js";

register("./k6_loader.mjs", import.meta.url);

const RUN = "shim1";
const T0 = 1_700_000_000_000;
const NONCE_PATTERN = /"admission_nonce":"([0-9a-f]{32})"/;

class FakeSocket {
  constructor(clock) {
    this.clock = clock;
    this.handlers = {};
    this.sent = [];
    this.intervals = [];
    this.closed = false;
  }
  on(event, fn) {
    (this.handlers[event] ||= []).push(fn);
  }
  emit(event, ...args) {
    for (const fn of this.handlers[event] || []) fn(...args);
  }
  send(data) {
    this.sent.push(JSON.parse(data));
  }
  setInterval(fn) {
    this.intervals.push(fn);
  }
  close() {
    if (this.closed) return;
    this.closed = true;
    this.emit("close", 1000);
  }
  // Advance the clock in 100 ms steps, running the interval callbacks.
  run(untilMs) {
    while (this.clock.now < untilMs && !this.closed) {
      this.clock.now += 100;
      for (const fn of this.intervals) fn();
    }
  }
  admit() {
    const join = this.sent.find((frame) => frame.type === "join");
    this.emit(
      "message",
      JSON.stringify({
        type: "room_admitted",
        room: join.room,
        nonce: join.payload.admission_nonce,
      }),
    );
    return join;
  }
}

function makeEnvironment({ config, vu, scripts, postHandler }) {
  const clock = { now: T0 };
  const events = {
    counters: {},
    trends: {},
    posts: [],
    sockets: [],
    sleeps: [],
  };
  const metric = (store) =>
    class {
      constructor(name) {
        this.name = name;
        store[name] = [];
      }
      add(value) {
        store[this.name].push(value);
      }
    };
  const members = config.topology.members_per_room;
  const rooms = Array.from({ length: config.topology.rooms }, (_, room) => ({
    chat_id: `room-${room}`,
    members: Array.from({ length: members }, (_, member) => ({
      user_id: `user-${room}-${member}`,
      access_token: `tok-${room}-${member}`,
    })),
  }));
  let connection = 0;
  globalThis.__k6 = {
    k6: {
      sleep: (seconds) => {
        clock.now += seconds * 1000;
        events.sleeps.push(seconds);
      },
    },
    "k6/metrics": {
      Counter: metric(events.counters),
      Trend: metric(events.trends),
    },
    "k6/data": {
      SharedArray: function SharedArray(_, factory) {
        return factory();
      },
    },
    "k6/execution": { vu: { idInTest: vu }, scenario: { startTime: T0 } },
    "k6/http": {
      CookieJar: class {},
      post(url, body, params) {
        events.posts.push({ url, body, params });
        const reply = postHandler ? postHandler(url, body, events) : null;
        return (
          reply || {
            status: url.endsWith("/ws/ticket") ? 201 : 200,
            timings: { duration: 5 },
            json: () => `ticket-${events.posts.length}`,
          }
        );
      },
    },
    "k6/ws": {
      connect(url, params, callback) {
        const socket = new FakeSocket(clock);
        events.sockets.push(socket);
        callback(socket);
        const script = scripts[Math.min(connection, scripts.length - 1)];
        connection += 1;
        return script(socket, clock) ?? { status: 101 };
      },
    },
  };
  globalThis.__ENV = {
    API_BASE_URL: "http://127.0.0.1:18000",
    WS_URL: "ws://127.0.0.1:8083",
    WS_LOAD_COMPOSE_PROJECT: "ue-wsload-lab",
    WS_LOAD_DISPOSABLE_TARGET_CONFIRMATION: "I_UNDERSTAND_SYNTHETIC_DATA",
  };
  globalThis.open = (path) =>
    path === "config" ? JSON.stringify(config) : JSON.stringify({ rooms });
  Date.now = () => clock.now;
  return { clock, events };
}

let importCounter = 0;
async function loadScript(env) {
  globalThis.__ENV.WS_LOAD_CONFIG = "config";
  globalThis.__ENV.WS_LOAD_FIXTURE = "fixture";
  importCounter += 1;
  return import(`../ws_load.js?case=${importCounter}`);
}

function baseConfig(overrides = {}) {
  return {
    scenario: "steady_fanout",
    profile: "smoke",
    kind: "steady",
    run_id: RUN,
    topology: {
      rooms: 1,
      receivers_per_room: 4,
      healthy_receivers_per_room: 4,
      slow_per_room: 0,
      revoke_per_room: 0,
      members_per_room: 5,
      connections: 5,
    },
    traffic: { message_interval_ms: 2000, message_bytes: 128 },
    timeline_ms: {
      connect_spread_ms: 0,
      send_start_ms: 1000,
      warmup_end_ms: 6000,
      send_end_ms: 30000,
      end_ms: 40000,
    },
    client_behaviour: {
      reconnect_base_delay_ms: 1000,
      reconnect_max_delay_ms: 30000,
      reconnect_max_attempts: 3,
    },
    heartbeat_interval_ms: 30000,
    rules: [],
    k6_graceful_stop_s: 60,
    source_ips: 1,
    ...overrides,
  };
}

const chatFrame = (room, seq, sentAt, extra = "") =>
  JSON.stringify({
    type: "new_message",
    seq,
    resume_token: `rt-${seq}`,
    payload: {
      message: {
        content: core.buildContent(RUN, room, seq, sentAt, 128) + extra,
      },
    },
  });

test("a healthy receiver counts unique deliveries, duplicates, gaps and post-warm-up latency", async () => {
  const env = makeEnvironment({
    config: baseConfig(),
    vu: 2,
    scripts: [
      (socket, clock) => {
        socket.emit("open");
        socket.admit();
        clock.now = T0 + 2000; // inside the warm-up window
        socket.emit("message", chatFrame(0, 0, T0 + 1900));
        clock.now = T0 + 8200; // after warm-up
        socket.emit("message", chatFrame(0, 1, T0 + 8000));
        socket.emit("message", chatFrame(0, 1, T0 + 8000));
        socket.emit("message", chatFrame(0, 3, T0 + 8100));
        socket.close();
      },
    ],
  });
  const script = await loadScript(env);
  script.default(script.setup());
  const { counters, trends } = env.events;
  assert.equal(counters.ws_load_connect_attempts.length, 1);
  assert.equal(counters.ws_load_connect_ok.length, 1);
  assert.equal(counters.ws_load_deliveries.length, 3);
  assert.equal(counters.ws_load_duplicate_deliveries.length, 1);
  assert.deepEqual(counters.ws_load_sequence_gaps, [1]);
  assert.deepEqual(
    trends.ws_load_delivery_ms,
    [200, 100],
    "the warm-up message has no latency sample",
  );
  assert.equal(
    counters.ws_load_unexpected_closes.length,
    1,
    "a close the client did not ask for",
  );
});

test("a sender posts form-encoded messages and repeats the same sequence after a failure", async () => {
  let failNext = true;
  const env = makeEnvironment({
    config: baseConfig(),
    vu: 1,
    postHandler: (url) => {
      if (url.includes("/messages") && failNext) {
        failNext = false;
        return { status: 503, timings: { duration: 3 } };
      }
      return null;
    },
    scripts: [
      (socket, clock) => {
        socket.emit("open");
        socket.admit();
        socket.run(T0 + 9000);
        socket.close();
      },
    ],
  });
  const script = await loadScript(env);
  script.default(script.setup());
  const sends = env.events.posts.filter((post) =>
    post.url.includes("/messages"),
  );
  assert.ok(sends.length >= 3, `sent ${sends.length}`);
  assert.equal(typeof sends[0].body.content, "string");
  assert.equal(sends[0].params.headers.Authorization, "Bearer tok-0-0");
  assert.equal(
    sends[0].params.headers["Idempotency-Key"],
    sends[1].params.headers["Idempotency-Key"],
  );
  assert.notEqual(
    sends[1].params.headers["Idempotency-Key"],
    sends[2].params.headers["Idempotency-Key"],
  );
  assert.equal(env.events.counters.ws_load_send_failures.length, 1);
  assert.equal(
    env.events.counters.ws_load_messages_sent.length,
    sends.length - 1,
  );
  assert.ok(
    env.events.posts.every((post) => post.params.jar),
    "every request carries the private cookie jar",
  );
  assert.ok(
    env.events.posts.every(
      (post) => post.params.headers["User-Agent"] === "ue-wsload/1",
    ),
    "every request carries the User-Agent the seeder logged in with",
  );
});

test("a slow consumer stops reading and is counted when the hub drops it", async () => {
  const config = baseConfig({
    kind: "slow",
    scenario: "slow_consumers",
    topology: {
      rooms: 1,
      receivers_per_room: 4,
      healthy_receivers_per_room: 3,
      slow_per_room: 1,
      revoke_per_room: 0,
      members_per_room: 5,
      connections: 5,
    },
  });
  config.timeline_ms.slow_delay_ms = 5000;
  const env = makeEnvironment({
    config,
    vu: 5,
    scripts: [
      (socket, clock) => {
        socket.emit("open");
        socket.admit();
        socket.emit("message", chatFrame(0, 0, clock.now));
        socket.close();
      },
    ],
  });
  const script = await loadScript(env);
  script.default(script.setup());
  assert.deepEqual(
    env.events.sleeps.filter((seconds) => seconds === 5),
    [5],
  );
  assert.equal(env.events.counters.ws_load_slow_frames.length, 1);
  assert.equal(env.events.counters.ws_load_slow_closed.length, 1);
  assert.equal(
    env.events.counters.ws_load_deliveries.length,
    0,
    "slow frames are not healthy deliveries",
  );
  assert.equal(env.events.counters.ws_load_unexpected_closes.length, 0);
});

test("a revoked member signs out, the close time is recorded and its token gets no new ticket", async () => {
  const config = baseConfig({
    kind: "revocation",
    scenario: "revocation_under_load",
    topology: {
      rooms: 1,
      receivers_per_room: 4,
      healthy_receivers_per_room: 3,
      slow_per_room: 0,
      revoke_per_room: 1,
      members_per_room: 5,
      connections: 5,
    },
  });
  config.timeline_ms.revoke_at_ms = 8000;
  let revoked = false;
  const env = makeEnvironment({
    config,
    vu: 5,
    postHandler: (url) => {
      if (url.endsWith("/api/v1/auth/logout")) {
        revoked = true;
        return { status: 200, timings: { duration: 4 } };
      }
      if (url.endsWith("/ws/ticket") && revoked)
        return { status: 401, timings: { duration: 4 } };
      return null;
    },
    scripts: [
      (socket, clock) => {
        socket.emit("open");
        socket.admit();
        socket.run(T0 + 8200);
        assert.equal(revoked, true);
        clock.now += 300;
        socket.emit("message", chatFrame(0, 0, clock.now));
        clock.now += 2500;
        socket.emit("message", chatFrame(0, 1, clock.now));
        socket.emit("close", 4401);
        socket.closed = true;
      },
    ],
  });
  const script = await loadScript(env);
  script.default(script.setup());
  const { counters, trends, posts } = env.events;
  assert.equal(counters.ws_load_revoke_calls.length, 1);
  assert.equal(counters.ws_load_revoke_errors.length, 0);
  assert.equal(trends.ws_load_revoke_close_ms.length, 1);
  assert.equal(
    counters.ws_load_post_revocation_frames.length,
    1,
    "only the frame after the 2 s grace counts",
  );
  assert.equal(counters.ws_load_revoked_reconnect_accepted.length, 0);
  assert.ok(
    posts.at(-1).url.endsWith("/ws/ticket"),
    "the revoked token asks for a ticket after the close",
  );
});

test("clients reconnect with a resume token after the hub restarts and record the outage", async () => {
  const config = baseConfig({
    kind: "restart",
    scenario: "reconnect_after_restart",
  });
  config.timeline_ms.restart_at_ms = 9000;
  const env = makeEnvironment({
    config,
    vu: 2,
    scripts: [
      (socket, clock) => {
        socket.emit("open");
        socket.admit();
        socket.emit("message", chatFrame(0, 0, clock.now));
        clock.now = T0 + 9000;
        socket.emit("close", 1012);
        socket.closed = true;
      },
      (socket, clock) => {
        socket.emit("open");
        socket.admit();
        socket.emit("message", chatFrame(0, 0, clock.now));
        socket.emit("message", chatFrame(0, 1, clock.now));
        clock.now = T0 + config.timeline_ms.end_ms;
        socket.close();
      },
    ],
  });
  const script = await loadScript(env);
  script.default(script.setup());
  const [first, second] = env.events.sockets;
  assert.equal(
    first.sent.find((f) => f.type === "join").resume_token,
    undefined,
  );
  assert.equal(second.sent.find((f) => f.type === "join").resume_token, "rt-0");
  const { counters, trends } = env.events;
  assert.equal(counters.ws_load_reconnect_attempts.length, 1);
  assert.equal(counters.ws_load_reconnect_ok.length, 1);
  assert.equal(trends.ws_load_reconnect_ms.length, 1);
  assert.equal(counters.ws_load_reconnect_gave_up.length, 0);
  assert.equal(
    counters.ws_load_duplicate_deliveries.length,
    1,
    "the replayed sequence 0 is a duplicate",
  );
  assert.equal(counters.ws_load_deliveries.length, 2);
  assert.equal(
    counters.ws_load_unexpected_closes.length,
    0,
    "an outage is not an unexpected close in this scenario",
  );
});

test("a client gives up after the configured number of failed reconnects", async () => {
  const config = baseConfig({
    kind: "restart",
    scenario: "reconnect_after_restart",
  });
  const env = makeEnvironment({
    config,
    vu: 2,
    scripts: [
      (socket) => {
        socket.emit("open");
        socket.admit();
        socket.emit("close", 1012);
        socket.closed = true;
      },
      () => ({ status: 0 }),
    ],
  });
  const script = await loadScript(env);
  script.default(script.setup());
  assert.equal(env.events.counters.ws_load_reconnect_gave_up.length, 1);
  assert.equal(env.events.counters.ws_load_reconnect_attempts.length, 3);
  assert.equal(env.events.counters.ws_load_reconnect_ok.length, 0);
});

test("a ticket failure is a connect error and no socket is opened", async () => {
  const env = makeEnvironment({
    config: baseConfig(),
    vu: 2,
    postHandler: (url) =>
      url.endsWith("/ws/ticket")
        ? { status: 429, timings: { duration: 2 } }
        : null,
    scripts: [() => assert.fail("no upgrade without a ticket")],
  });
  const script = await loadScript(env);
  script.default(script.setup());
  assert.equal(env.events.counters.ws_load_ticket_errors.length, 1);
  assert.equal(env.events.counters.ws_load_connect_errors.length, 1);
  assert.equal(env.events.sockets.length, 0);
});

test("setup accepts a disposable project and refuses anything else", async () => {
  const env = makeEnvironment({
    config: baseConfig(),
    vu: 1,
    scripts: [() => null],
  });
  const script = await loadScript(env);
  assert.deepEqual(script.setup(), { runId: RUN });
  globalThis.__ENV.WS_LOAD_COMPOSE_PROJECT = "production";
  assert.throws(() => script.setup(), /WS_LOAD_COMPOSE_PROJECT/);
  globalThis.__ENV.WS_LOAD_COMPOSE_PROJECT = "ue-wsload-lab";
  globalThis.__ENV.WS_LOAD_DISPOSABLE_TARGET_CONFIRMATION = "yes";
  assert.throws(() => script.setup(), /confirmation/);
});

test("setup refuses a target outside the local stand", async () => {
  const env = makeEnvironment({
    config: baseConfig(),
    vu: 1,
    scripts: [() => null],
  });
  const script = await loadScript(env);
  for (const [name, url] of [
    ["API_BASE_URL", "http://api.example.com"],
    ["API_BASE_URL", "http://127.0.0.1@api.example.com"],
    ["WS_URL", "ws://localhost.example.com"],
    ["WS_URL", "ws://2130706433"],
  ]) {
    const local = globalThis.__ENV[name];
    globalThis.__ENV[name] = url;
    assert.throws(() => script.setup(), new RegExp(name, "u"), url);
    globalThis.__ENV[name] = local;
  }
  assert.equal(env.events.posts.length, 0);
});

test("the summary keeps only load metrics and never the fixture", async () => {
  const env = makeEnvironment({
    config: baseConfig(),
    vu: 1,
    scripts: [() => null],
  });
  globalThis.__ENV.WS_LOAD_SUMMARY = "summary-path";
  const script = await loadScript(env);
  const output = script.handleSummary({
    state: { testRunDurationMs: 42 },
    metrics: {
      ws_load_deliveries: { type: "counter", values: { count: 3 } },
      http_req_duration: { type: "trend", values: { "p(95)": 9 } },
      vus: { type: "gauge", values: { value: 1 } },
    },
  });
  const written = JSON.parse(output["summary-path"]);
  assert.deepEqual(Object.keys(written.metrics).sort(), [
    "http_req_duration",
    "ws_load_deliveries",
  ]);
  assert.equal(written.run_id, RUN);
  assert.equal(JSON.stringify(written).includes("tok-"), false);
});
