import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import * as core from "./core.js";

const golden = JSON.parse(
  readFileSync(new URL("./slot_cases.json", import.meta.url), "utf8"),
);
const RUN = "run-1";

test("assignSlot matches the golden table", () => {
  for (const item of golden.cases) {
    const slot = core.assignSlot(item.vu, golden.topology);
    if (item.room === null) {
      assert.equal(slot, null, `vu ${item.vu}`);
    } else {
      assert.deepEqual(slot, {
        room: item.room,
        member: item.member,
        cohort: item.cohort,
      });
    }
  }
});

test("marker round-trips and survives padding", () => {
  const content = core.buildContent(RUN, 7, 42, 1_700_000_000_123, 300);
  assert.equal(content.length, 300);
  assert.deepEqual(core.parseMarker(`{"content":"${content}"}`, RUN, 7), {
    seq: 42,
    sentAt: 1_700_000_000_123,
  });
});

test("marker rejects another run, another room or a malformed number", () => {
  const marker = core.buildMarker(RUN, 7, 42, 1_700_000_000_123);
  assert.equal(core.parseMarker(marker, "run-2", 7), null);
  assert.equal(core.parseMarker(marker, RUN, 8), null);
  assert.equal(core.parseMarker("UEWSLOAD|run-1|7|4x|17|", RUN, 7), null);
  assert.equal(core.parseMarker("UEWSLOAD|run-1|7|4|", RUN, 7), null);
  assert.equal(core.parseMarker("no marker here", RUN, 7), null);
});

test("room 1 does not match room 10", () => {
  const marker = core.buildMarker(RUN, 10, 3, 5);
  assert.equal(core.parseMarker(marker, RUN, 1), null);
  assert.deepEqual(core.parseMarker(marker, RUN, 10), { seq: 3, sentAt: 5 });
});

test("content that cannot hold the marker is rejected", () => {
  assert.throws(() => core.buildContent(RUN, 1, 1, 1, 10), /cannot hold/);
});

test("run id must be a short safe label", () => {
  for (const bad of ["", "a b", "x".repeat(33), "run|1", null, 5]) {
    assert.throws(() => core.assertRunId(bad), /run id/);
  }
  assert.equal(core.assertRunId("Run_1-b"), "Run_1-b");
});

test("ledger separates new, duplicate and missing sequence numbers", () => {
  const ledger = new core.DeliveryLedger();
  assert.equal(ledger.record(0), "new");
  assert.equal(ledger.record(1), "new");
  assert.equal(ledger.record(1), "duplicate");
  assert.equal(ledger.record(4), "new");
  assert.equal(ledger.unique, 3);
  assert.equal(ledger.duplicates, 1);
  assert.equal(ledger.highest, 4);
  assert.equal(ledger.gaps, 2);
});

test("an empty ledger has no gaps", () => {
  assert.equal(new core.DeliveryLedger().gaps, 0);
});

test("join frame mirrors the frontend and validates the nonce", () => {
  const nonce = "a1".repeat(16);
  assert.deepEqual(JSON.parse(core.joinFrame("room-a", nonce, null)), {
    type: "join",
    room: "room-a",
    payload: { admission_nonce: nonce },
  });
  assert.equal(
    JSON.parse(core.joinFrame("room-a", nonce, "tok")).resume_token,
    "tok",
  );
  assert.throws(
    () => core.joinFrame("room-a", "SHORT", null),
    /32 lowercase hex/,
  );
  assert.throws(() => core.heartbeatFrame("nothex"), /32 lowercase hex/);
});

test("admission and heartbeat frames are matched exactly", () => {
  const nonce = "a1".repeat(16);
  const admitted = JSON.stringify({ type: "room_admitted", room: "r", nonce });
  assert.equal(core.isRoomAdmitted(admitted, "r", nonce), true);
  assert.equal(core.isRoomAdmitted(admitted, "other", nonce), false);
  assert.equal(core.isRoomAdmitted("not json", "r", nonce), false);
  const pong = JSON.stringify({ type: "heartbeat_pong", nonce });
  assert.equal(core.isHeartbeatPong(pong, nonce), true);
  assert.equal(core.isHeartbeatPong(pong, "f".repeat(32)), false);
});

test("resume token is read from a chat frame", () => {
  assert.equal(
    core.extractResumeToken('{"seq":3,"resume_token":"abc-_9"}'),
    "abc-_9",
  );
  assert.equal(core.extractResumeToken('{"seq":3}'), null);
});

test("randomHex32 yields 32 lowercase hex characters", () => {
  assert.match(core.randomHex32(), /^[0-9a-f]{32}$/);
  assert.equal(
    core.randomHex32(() => 0.999999),
    "f".repeat(32),
  );
});

test("full-jitter delay doubles to the cap and scales with the random draw", () => {
  assert.equal(
    core.fullJitterDelayMs(0, () => 0.5, 1000, 30000),
    500,
  );
  assert.equal(
    core.fullJitterDelayMs(3, () => 0.5, 1000, 30000),
    4000,
  );
  assert.equal(
    core.fullJitterDelayMs(9, () => 0.5, 1000, 30000),
    15000,
  );
  assert.equal(
    core.fullJitterDelayMs(2, () => 0, 1000, 30000),
    0,
  );
});

test("sender phases and connect delays spread evenly", () => {
  assert.equal(core.senderPhaseMs(0, 4, 2000), 0);
  assert.equal(core.senderPhaseMs(3, 4, 2000), 1500);
  assert.equal(core.connectDelayMs(1, 20, 5000), 0);
  assert.equal(core.connectDelayMs(11, 20, 5000), 2500);
  assert.equal(core.connectDelayMs(5, 20, 0), 0);
  assert.equal(core.connectDelayMs(1, 1, 5000), 0);
});

test("thresholds keep only k6 metrics and use the rule operator", () => {
  const rules = [
    { metric: "ws_load_delivery_ms", stat: "p(95)", op: "<=", value: 500 },
    { metric: "ws_load_delivery_ms", stat: "p(99)", op: "<=", value: 1000 },
    { metric: "ws_load_send_failures", stat: "count", op: "==", value: 0 },
    { metric: "derived.lost_deliveries", stat: "value", op: "==", value: 0 },
    { metric: "probe.rss_peak_bytes", stat: "value", op: "<=", value: 1 },
  ];
  assert.deepEqual(core.buildThresholds(rules), {
    ws_load_delivery_ms: ["p(95)<=500", "p(99)<=1000"],
    ws_load_send_failures: ["count==0"],
  });
});

test("buildOptions makes one single-iteration scenario per virtual user", () => {
  const options = core.buildOptions({
    scenario: "steady_fanout",
    topology: { connections: 20 },
    timeline_ms: { end_ms: 120000 },
    k6_graceful_stop_s: 60,
    rules: [],
  });
  const scenario = options.scenarios.steady_fanout;
  assert.equal(scenario.executor, "per-vu-iterations");
  assert.equal(scenario.vus, 20);
  assert.equal(scenario.iterations, 1);
  assert.equal(scenario.maxDuration, "180s");
  assert.equal(options.systemTags.includes("url"), false);
});

const targets = JSON.parse(
  readFileSync(new URL("./target_cases.json", import.meta.url), "utf8"),
);

test("assertLocalUrl accepts the local stand and nothing else", () => {
  for (const authority of targets.local) {
    for (const scheme of ["http", "ws"]) {
      const url = `${scheme}://${authority}`;
      assert.equal(core.assertLocalUrl(url, [scheme], "URL"), url);
    }
  }
  for (const authority of targets.refused) {
    assert.throws(
      () => core.assertLocalUrl(`http://${authority}`, ["http"], "URL"),
      /local stand/u,
      JSON.stringify(authority),
    );
  }
  assert.throws(
    () => core.assertLocalUrl("ftp://localhost", ["http"], "URL"),
    /local stand/u,
  );
});

test("k6 follows no redirect", () => {
  const options = core.buildOptions({
    scenario: "steady_fanout",
    timeline_ms: { end_ms: 1000 },
    k6_graceful_stop_s: 1,
    topology: { connections: 1 },
    rules: [],
  });
  assert.equal(options.maxRedirects, 0);
});
