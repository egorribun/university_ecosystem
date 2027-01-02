# Performance lab protocol (v1.1)

This protocol fixes how the two v1.1 performance items are measured and compared:
WebSocket and chat-path load, and the browser lab (Core Web Vitals and Lighthouse).
Both were deferred from v1.0.0 in the
[MVP master plan](../superpowers/plans/MVP_MASTER_PLAN.md), sections 1, 6.3 and 12, and in the
[v1.0.0 release notes](../releases/v1.0.0.md). Nothing here is part of the release gate. The
[regression baseline](performance-regression-baseline.md) keeps governing the paired Go and Rust
benchmarks. [ADR-047](../adr/ADR-047-risk-based-quality-policy.md) states no WebSocket or Web
Vitals figure and, in stage Q4, moves chaos and other heavy lanes to scheduled or manual runs;
this protocol adds no required check. A target marked **proposal** is a suggestion for the
owner. It is not policy until the owner accepts it.

## 1. Targets and where they come from

| Target                                          | Value                                                                                                                                                                                 | Source                                                                                        |
| ----------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------- |
| WS load profile                                 | 1000 connections, 500 pairs, 100 messages per second, 30 minutes                                                                                                                      | plan section 12                                                                               |
| Delivery latency                                | p95 at most 500 ms                                                                                                                                                                    | plan section 12                                                                               |
| Lost deliveries, duplicated deliveries          | none                                                                                                                                                                                  | duplicates: `ws_hub_mvp_load_test.js`; lost: proposal (the script tolerates 175000 of 180000) |
| Connect latency                                 | p95 at most 2000 ms                                                                                                                                                                   | proposal                                                                                      |
| Navbar CLS, map long tasks, lab INP, Lighthouse | below 0.1, below 50 ms, at most 200 ms at CPU 4x and Slow 4G, at least 0.95                                                                                                           | plan section 6.3                                                                              |
| LHCI lab gate                                   | performance, accessibility and best-practices scores at least 0.95 (SEO at least 0.9 on public routes); LCP at most 2500 ms, TBT at most 200 ms, CLS at most 0.05 (medians of 3 runs) | `.lighthouserc.js`, `frontend/scripts/run-lhci.mjs`                                           |

Every other threshold in `tests/performance/ws_load/profiles.json` is a proposal. Each rule there
carries a `source` of `plan`, `existing` or `proposal`, and the report prints it beside the verdict.
The proposals are: p99 delivery at most 1000 ms, heartbeat round trip p95 at most 250 ms, memory
growth over the steady window at most 10 percent, goroutines back to baseline within 10 after the
stop, connect latency p95 at most 2000 ms, reconnect p95 at most 30 s (the frontend backoff cap), revoked socket closed within 2 s at
p95 and 5 s at the maximum, no frame to a revoked socket after 2 s, connect success at least 99
percent, and every slow consumer evicted. The comparison settings below are proposals too.

## 2. What already exists

- k6 2.3.0, pinned by checksum in the `ws-stress-test` job of `ci.yml`. CI only runs `k6 inspect`
  on `tests/performance/ws_hub_mvp_load_test.js`; no job executes a load run.
- `tests/performance/ws_hub_mvp_load_test.js` is the plan profile for one scenario (steady
  fan-out of 500 pairs). It needs a fixture of 500 pairs prepared outside the repository, nine
  or more source IPs and a disposable Compose project.
- `tests/chaos/test_resilience.py` stops and starts ws-hub and checks the gateway answer. It does not
  measure clients.
- ws-hub exposes `ws_hub_active_connections`, `ws_hub_active_goroutines`,
  `ws_hub_broadcast_queue_depth`, `ws_hub_broadcast_drops_total`,
  `ws_hub_messages_delivered_total`, `ws_hub_sessions_revoked_total` and the Go and process
  collectors (`process_resident_memory_bytes`, `go_goroutines`) on a scrape-only listener,
  `WS_HUB_METRICS_ADDR`, bound to loopback inside the container by default. The Compose Prometheus
  (`infrastructure/observability/prometheus.yml`) scrapes `ws-hub-metrics:9108`:
  `docker-compose.full.yml` and `docker-compose.observability.yml` bind that name, which is a
  network alias of ws-hub on the `internal` network only, so `public`, `revocation_net` and the
  host cannot reach the unauthenticated endpoint. A repository test pins this wiring; no scrape of
  a running stack has been recorded yet. Factual alerts live in
  `infrastructure/observability/alerts/ws-hub.yaml` (loaded by Compose Prometheus via
  `alerts/*.yaml` and validated by `scripts/quality/check_prometheus_alert_rules.py`): `WsHubDown`
  and `WsHubBroadcastDrops` only; proposed limits for latency, memory/RSS and goroutines remain
  proposals in this protocol rather than alert expressions. The portable reference dashboard is
  `docs/observability/ws-hub-dashboard.json` (matching the `grafana-dashboard.json` schema; Compose
  Grafana provisions both). The ws-hub image has no shell,
  so host-side probing via `probe.py` uses `compose.metrics.yml` to publish `127.0.0.1:19108` on
  the disposable load stack.
- Hub limits that shape a run: 120 upgrades per minute per source IP (token bucket),
  `WS_SEND_BUFFER_SIZE` 256 per client, 60 KiB frame and 64 KiB read limits, 30 s ping with a
  60 s read deadline, a 10 s write deadline (5 s for direct close control frames; 10 s for queued close frames), slow clients evicted with close code 1013, revoked
  sessions closed with 4401, and a 60 sends per minute per user chat write limit on the backend.
  The shipped Compose files cap ws-hub at 0.30 CPU and 256 MB; the full profiles can saturate
  that, so read their memory and goroutine figures as figures inside the cap.
  `ws_hub_sessions_revoked_total` counts only evictions that arrive as NATS control events, so a
  sign-out through the backend does not move it; the probe keeps the raw series in `probe.jsonl`,
  and no rule or report figure depends on it.
- Browser lab: `frontend/scripts/run-lhci.mjs` (`npm run lhci`, mobile emulation, devtools
  throttling, 3 runs per URL), `frontend/scripts/lhci-windows-fallback.mjs` (`npm run lhci:windows`,
  diagnostics only), the `lhci-linux.yml` workflow, `navbar-layout-stability.live.spec.ts`,
  `map-zoom-longtask.live.spec.ts` (50 ms threshold) and the web-vitals collector in
  `frontend/src/app/webVitals.ts`. Two lab recorders (section 9) add lab INP, navbar CLS and map
  long tasks as records that no gate reads.

`ws_hub_mvp_load_test.js` used to post messages with a JSON body, but
`POST /api/v1/chats/{id}/messages` reads `content` as a form field (the generated OpenAPI document
lists only `multipart/form-data`), so the body arrived empty and the service rejects an empty
message. The script now sends a form-encoded body. A rejected message was already counted in
`ws_mvp_send_failures`, which has the threshold `count==0`, so such a run could not pass. No
earlier result exists and no document cites one.

## 3. Scenarios

`tests/performance/ws_load/profiles.json` is the single source. `python -m scripts.loadtest list`
shows every scenario and size, and `plan` resolves one of them. The k6 script
`tests/performance/ws_load/ws_load.js` reads the resolved plan, so the traffic, the thresholds and
the report rules cannot differ.

| Scenario                  | What happens                                                                                                                          | Smoke                                                    | Full                                                                          |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `connect_storm`           | every client requests a ticket, upgrades and joins within a short window, then receives a few probe messages                          | 20 clients, 76 s (run time including both probe windows) | 1000 clients in 10 s, 10 source IPs                                           |
| `steady_fanout`           | constant message rate through rooms                                                                                                   | 4 rooms of 5, 175 s                                      | 500 pairs, 100 messages per second, 30 minutes (plan); `wide`: 20 rooms of 50 |
| `slow_consumers`          | some receivers stop reading for 5 s per frame, 16 KiB messages                                                                        | 1 slow of 4 per room, 240 s                              | 2 of 19 per room, 50 rooms                                                    |
| `reconnect_after_restart` | the hub container is restarted mid-run; clients reconnect with the frontend full-jitter backoff and resume from their last checkpoint | restart 50 s into sending, 255 s                         | 1000 clients, 20 source IPs                                                   |
| `revocation_under_load`   | one member per room signs out mid-run                                                                                                 | 4 revoked of 20, 180 s                                   | 100 revoked of 1000                                                           |

Smoke sizes keep one source IP below the hub upgrade budget, so they run on a developer machine.
Full sizes declare the source IPs they need (`--local-ips`), and the resolver refuses a profile that
exceeds a documented limit (upgrade budget, chat write limit, group size of 100, message size).
The hub keys its upgrade bucket on the peer address it sees. Through a Docker-published port every
client can arrive from the bridge gateway address, so `--local-ips` helps only if the hub sees the
distinct addresses. Otherwise all clients share one 120 per minute bucket and the run measures the
limiter, not the hub. The load scripts accept loopback targets only, so k6 cannot run inside the
project's network.

A setup for the MVP profile and the full sizes that keeps the addresses apart is a Linux host with
ws-hub on the host network (`network_mode: host` in an override for the disposable project, which
also drops its `ports` and `networks` and points it at its dependencies through addresses published
on loopback). The hub then listens on `WS_HUB_PORT` (8081) and k6 connects to
`ws://127.0.0.1:8081` with `--local-ips=127.0.0.2-127.0.0.10` (or a longer range for more source
IPs); Linux answers on all of `127.0.0.0/8` without further configuration. The MVP script also takes
the same addresses as a comma-separated list in `WS_MVP_SOURCE_IPS`; the lab runner takes
`WS_LOAD_SOURCE_IPS`. The backend behind a published port still sees one address, which the overlay's
raised limits have to absorb. This path has not been run yet, and the repository holds no override
file for it. Without it, raise the budget on the disposable stack with
`WS_LOAD_UPGRADE_RATE_PER_MINUTE` and record it with `--stack`.

Measurements, per scenario (the report lists each):

- Delivery latency is measured from the moment before the REST send to the frame arriving on a
  healthy receiver, on one clock. The first `warmup_s` seconds of sends are excluded from the
  percentiles but still counted for loss. `ws_load_send_ms` gives the REST part and the heartbeat
  round trip gives the hub-only part.
- Lost deliveries are `sent x healthy receivers - unique deliveries`. Duplicates are repeats of a
  sequence number per receiver and room. Sequence gaps are holes below the highest sequence seen.
  Slow and revoked cohorts are not counted as healthy.
- Connection errors are ticket failures, failed upgrades (429 counted separately), closes of
  healthy sockets, and reconnect attempts that gave up.
- Memory and goroutines come from the hub: peak resident memory, growth between the first and
  last fifth of the steady window, `ws_hub_active_goroutines` peak and per connection, queue
  depth, broadcast drops, and the connection and goroutine count after the stop.
- Revocation: time from sign-out to the closed socket (it includes the sign-out request), sockets
  still open after 10 s, frames after 2 s, and whether the revoked token still obtains a ticket.

Reconnect delays use the frontend's full-jitter backoff (1 s base, 30 s cap); the 10-attempt cap
belongs only to the load script (the browser keeps retrying at the 30 s cap). The script resets
its attempt counter when a socket is admitted; the frontend resets it after the connection has
stayed up for 30 s. The difference does not matter for one hub restart.

Users are synthetic and created by the run (`wsload-<run id>-NNNNN@example.com`, random passwords
that are never stored) through the public registration, login and chat routes. Messages carry a
marker and run-scoped idempotency keys.

## 4. Environment

1. One machine for both commits, nothing else heavy running, plugged in, with the same Docker
   memory limit for every run. The report records platform and CPU count, and the comparison
   refuses runs from different hosts.
2. A clean detached worktree at the commit under test (`git worktree add --detach <path> <sha>`),
   tracked files clean. The report records the commit and whether the tree was clean.
3. A disposable Compose project named `ue-wsload-<label>`: the layered files of the nightly
   `load-and-chaos` job (base, infra, go, `docker-compose.ci-loadtest.yml`) plus
   `tests/performance/ws_load/compose.metrics.yml`, which publishes the hub metrics listener and
   the backend on loopback and keeps every hub default. Follow the layering and `.secrets/`
   generation of "Prepare full chaos compose environment" and "Start the chaos dependency closure"
   in `.github/workflows/nightly-full-gate.yml`, noting that the workflow uses
   `cp .env.example .env` plus job `env:` overrides and only generates random `.secrets/`
   material, whereas `python -m scripts.loadtest preflight --prepare-dir <dir>` generates random
   throwaway secrets for both `.env` and `.secrets/`. It accepts either the clean detached
   worktree root (where Compose reads `./.env` and `./.secrets/`, allowed when the four target
   files are git-ignored) or a git-ignored directory (if staging elsewhere before copying them to
   the worktree root), and renders matching throwaway `.env` and `.secrets/` files without starting
   containers or printing secret values. It uses exclusive file creation, refuses symlinks and
   refuses to overwrite any existing file (naming the file and exiting `2`), never changes the
   permissions of directories it did not create, and on abort removes only the files and empty
   directories it created. `.secrets/*` files are `0644` (matching
   `.github/workflows/nightly-full-gate.yml`, "Prepare full chaos compose environment")
   so non-root containers (UIDs `10001` and `65532`) can read the bind mounts on Linux;
   `preflight.py` also sets a newly created `--prepare-dir` to `0700`, `.env` to `0600`
   (host-only, read by Compose), and newly created `.secrets/` to `0755`. That layering raises the default,
   sensitive, login, registration and WebSocket rate limits that seeding and the ticket calls would
   otherwise hit. Never use a shared or persistent stand.
4. Hub settings that a scenario changes (`WS_LOAD_SEND_BUFFER_SIZE=16` for slow consumers) are
   exported before `docker compose up`, because the overlay maps them to the hub, and passed to the
   run with `--stack KEY=VALUE`, so the report and the comparison see them. Secrets cannot be
   passed.
5. Access tokens last `ACCESS_TOKEN_EXPIRE_MINUTES` (60 in the settings, 30 in `.env.example`), and
   ws-hub closes a socket at its session expiry. Seeding is sequential, so seeding plus the run must
   fit in that lifetime. For the full `steady_fanout` raise it in `.env` before the stack starts,
   with ws-hub `WS_REVOCATION_REPLAY_WINDOW_SECONDS` at least that many seconds
   ([CONFIGURATION.md](../../CONFIGURATION.md)), and pass both with `--stack`.
6. The two commits use two projects (`ue-wsload-base`, `ue-wsload-cand`) built from their own
   worktrees and are started one at a time, because the published ports are fixed.
7. For the browser lane the Linux runner is authoritative: Windows headless Chrome reports no first
   contentful paint, so `npm run lhci:windows` is a diagnostic only. Record Lighthouse, Chrome and
   Node versions and the emulation settings with every run.

## 5. Procedure

1. Preflight: `python -m scripts.loadtest plan ...`, `run_scenario.sh --dry-run` and
   `python -m scripts.loadtest preflight --scenario ... --profile ... --project ue-wsload-...`
   (with optional `--prepare-dir DIR` and `--out FILE`) start no containers. Preflight exits `0`
   when all blocking checks pass (including memory/disk warnings), `1` on a blocking failure and
   `2` on invalid input; memory warnings are never gates. A set `API_BASE_URL`, `WS_URL` or
   `WS_LOAD_METRICS_URL` that does not point at the local stand is a blocking failure.
2. Warm-up. Start the project and run the scenario once with `--sequence 0` and an `--out-root`
   outside the two side directories; discard it. This warms images, connection pools and caches.
   Inside every run the first `warmup_s` seconds of sends do not enter the latency percentiles.
3. Repetitions: smoke, 5 measured runs per commit and scenario; full profiles, 3 per commit, which
   the comparison accepts only with `--min-pairs 3` and reports as indicative because 3 pairs cannot
   separate a small change from noise.
   An inconclusive result calls for more pairs, never for a looser threshold.
4. Order: interleave, base then candidate for each sequence number, switching projects between
   runs, so that drift hits both commits alike.
5. Each run is `scripts/loadtest/run_scenario.sh`: seed, sample the hub for 15 s, run k6, sample
   for 30 s after the last client closes, evaluate. A k6 exit code of 99 (a k6 threshold) is not a
   failure of the script; the report decides.
6. Comparison: `python -m scripts.loadtest compare --base DIR --candidate DIR --out FILE`.
7. Multi-run summary (before adopting any proposed threshold):
   `python -m scripts.loadtest summarize <run dirs...> --out FILE --markdown FILE.md` prints per-metric
   median, min, max, coefficient of variation, current rule, and a suggested threshold with its
   formula clearly labelled **proposal, not a gate**. It refuses mixed scenario, profile, host,
   commit, topology, traffic or stack settings. It uses only passing complete runs (at least 3 by
   default), excludes failed, incomplete and dirty-tree runs, prints no proposal and exits `3` when too few
   qualify, and exits `2` on mistyped, missing or empty paths.

## 6. Comparing two commits

The decision rule is the one `scripts/quality/compare_paired_benchmarks.py` already uses: a metric
regresses only when the paired median ratio (candidate over base) and the one-sided 95 percent
bootstrap lower bound of that median both exceed 1.10. Pairs are runs with the same sequence
number. On top of that:

- the comparison is invalid unless both sides have the same scenario, profile, topology, stack
  settings and host, one commit each, a full 40-hex commit, and the same sequence numbers;
- fewer than 5 pairs are refused unless `--min-pairs` lowers the minimum, and the result is then
  marked indicative; `--min-pairs` below 3 is an error;
- a run whose verdict is not `pass`, or that was made from a dirty or unrecorded tree, makes the
  comparison `inconclusive` with the run named in `reasons` (a measured regression stays one);
- an event count (lost, duplicated, failed, unexpected closes, gave up) with a zero baseline in
  every pair regresses when the candidate has any;
- where only some base values are zero there is no ratio: the metric passes if no pair got worse
  and is inconclusive otherwise;
- a metric that passes the rule but whose coefficient of variation across repeats exceeds the noise
  limit is inconclusive, not a pass. Proposed limits: 20 percent for latency percentiles, 5 percent
  for memory, 10 percent for goroutines per connection;
- the overall decision is `regression` if any metric regresses, otherwise `inconclusive` if any is
  inconclusive, otherwise `pass`. Exit codes are 0, 1 and 3, and 2 for invalid evidence.

A run that lost a probe sample (`probe.scrape_errors` above 0, also before the first or after the
last client) is not valid: its verdict is `incomplete`, never `pass`, so it cannot enter a passing
comparison or summary. A rule that fails on top of that still makes the verdict `fail`. In
`reconnect_after_restart` the samples lost while the runner restarts the hub, and for 10 s after,
are expected and not counted; a hub that answers again later than that makes the run not valid. The
restart itself may take at most 60 s (`probe.restart_s`); a longer one makes the run not valid too.
The profiles themselves are unchanged.

What is not noise: a lost or duplicated message, a failed send, a closed healthy socket, a leak
after the stop, or a revoked socket that stays open. Any of these fails the run on its own.

## 7. Clean stop

`run_scenario.sh` ends k6 and the sampler by process id on success, error, Ctrl+C and termination,
bounds k6 by the plan's time limit, and deletes the private directory that holds the fixture with
the access tokens. The Compose project stays up unless `--teardown` is given or
`--teardown-only --project NAME` is run; both remove only that project and its volumes. The hub
restart touches only the `ws-hub` container of the named project. After a run check that
`docker ps -a --filter label=com.docker.compose.project=<project>` lists only what you expect, that
no `k6` process remains, and that the report's `connections_after_stop` is 0.

## 8. What is recorded and where

Each run writes to `<out root>/<run id>/`; the default out root is `artifacts/performance/ws-load`,
which Git ignores. Use one out root per commit (`--out-root`) so that `compare` can read a side:

- `plan.json` (the resolved scenario), `summary.json` (k6 metrics), `probe.jsonl` (hub samples),
  `run.json` (start and end times, k6 exit code, hub restart times), `report.json` and `report.md`
  (verdict, every rule with its source), `k6.log`, and `hub_restarted_at` for the restart scenario;
- the report meta holds the commit, tree state, sequence, k6 version, stack settings, host facts
  and times. A comparison is written where `--out` says; keep it beside the two report sets.

Raw run files stay outside the repository (owner decision of 2026-12-23). The documentation keeps
only a short table of numbers with the conditions they were measured under (section 11).

The fixture, tokens, tickets, response bodies and e-mail addresses are never written to the run
directory. Results are evidence for a specific commit and host; a pass does not certify a later
commit. Copying a run into release evidence is a decision for the owner.

## 9. Browser lab lane

The unit of observation is the per-URL median of one `npm run lhci` collect (3 runs, as
configured). Proposal: a commit comparison takes 5 such observations per commit, interleaved, on
the Linux runner, and applies the rule of section 6 to LCP, TBT, CLS and the category scores; CLS is
often zero, so the zero rule applies to it.
`python -m scripts.loadtest compare-browser --base DIR --candidate DIR --out FILE` compares the
browser lane. Each side is a directory with one subdirectory per observation, whose trailing digits
are the sequence number that pairs base with candidate:

```text
base/obs-01/lhci-run-evidence.json   cand/obs-01/lhci-run-evidence.json
base/obs-01/lhr-<...>.json (3 runs)  cand/obs-01/lhr-<...>.json (3 runs)
base/obs-02/...                      cand/obs-02/...
```

It takes the median of the runs of an observation (`--runs-per-observation`, at least 3), requires 5
pairs by default (`--min-pairs`, at least 3), applies the section 6 paired ratio, one-sided 95 percent
bootstrap, noise limit and zero-baseline rules (for both CLS and TBT), treats a TBT rise below 50 ms in every pair as noise while no candidate value is above 200 ms (proposal), and exits `0` (pass), `1`
(regression), `2` (invalid evidence) or `3` (inconclusive). Metadata comes from
`lhci-run-evidence.json` (written by `frontend/scripts/lhci-run-evidence.mjs` with the measured
`checkout_sha`, `tracked_files_clean`, `runtime.host` and `runtime.node_version`) plus the LHR files
(Chrome version, Lighthouse version and URL host); `github_event_matches_checkout: false` is exit
`2`. Missing or mismatched host, URL host, Node version, Chrome version, a dirty or unknown git tree,
or no metrics on both sides give `inconclusive` with recorded `reasons`. The URL port is not compared, because a
static LHCI collect serves on a random one. The gate thresholds in `.lighthouserc.js` and `run-lhci.mjs` are not changed by this protocol.

Two recorders write JSON marked "record only, not a gate". No gate reads it, and a high INP, CLS or
long task is recorded without failing; the live specs already assert 0.1 and 50 ms.

- `frontend/scripts/lab-inp-measure.mjs`: interaction latencies and p98 INP on a 412 px touch
  viewport at CPU 4x and Slow 4G. With `LAB_USER_EMAIL` and `LAB_USER_PASSWORD` it measures
  `/news`, `/dashboard` (account menu, navigation drawer), `/events` and `/schedule`; without them
  only the two fields of `/login`, which a signed-in user cannot open.
- `frontend/scripts/lab-navbar-map-measure.mjs`: navbar CLS by the session-window definition over
  the page load and the whole scripted scroll at 1440 px and 390 px, and the long tasks of `/map`
  with a pinned map style and empty tiles: of the first load at both widths, and of button, wheel
  and pinch zoom. Both pages need the two variables. The first-load window opens at the navigation
  to `/map` and closes when the map has settled, so it covers the scripts of the page, hydration,
  MapLibre and WebGL. The HTTP cache is off, and the CPU is not throttled. The viewport comes from
  the address, as in the live zoom spec, so the campus fly-in does not play and is not measured.

Both accept a loopback `--base-url` only, sign in through the API (the password never enters a page
and no request follows a redirect), block the service worker, and open a page only after the app
reports hydration (`window.__APP_HYDRATED`). A run that cannot measure exits non-zero and writes no
record: failed sign-in, a redirect, no hydration, a missing or unsupported observer, an interaction
nobody observed, a click or typed text with no visible effect, a news page without a news item, a
page that did not scroll, a map that did not load or settle, or a camera that did not zoom. Neither
replaces an existing record: pass a new `--out` for every run.

## 10. Commands

Without a stand:

```bash
uv run --frozen --no-sync python -m pytest -q -p no:cacheprovider tests/test_ws_load_profiles.py tests/test_ws_load_probe.py tests/test_ws_load_seed.py tests/test_ws_load_report.py tests/test_ws_load_compare.py tests/test_ws_load_preflight.py tests/test_browser_lane_compare.py tests/test_ws_load_contract.py tests/test_ws_load_targets.py
uv run --frozen --no-sync python -m scripts.loadtest preflight --scenario steady_fanout --profile smoke --project ue-wsload-smoke
node --test "tests/performance/ws_load/helpers/*.test.mjs"
node --test frontend/scripts/lab-inp-measure.test.mjs frontend/scripts/lab-navbar-map-measure.test.mjs
k6 inspect tests/performance/ws_load/ws_load.js
bash scripts/loadtest/run_scenario.sh --scenario steady_fanout --profile smoke --run-id dry --dry-run
```

The Node tests run the pure helpers and `ws_load.js` itself against stand-ins for the k6 modules.
They check the script's own logic (counting, warm-up, reconnect, revocation); they model k6 and do
not replace `k6 inspect` or a smoke run.

Browser lane comparison runs offline over collected LHCI observation directories:

```bash
uv run --frozen --no-sync python -m scripts.loadtest compare-browser \
  --base artifacts/performance/browser-lab/base \
  --candidate artifacts/performance/browser-lab/cand \
  --out artifacts/performance/browser-lab/compare.json
```

Lab INP and navbar/map recording require a live stand (both are record-only, not wired into CI
gates); `--base-url` must be a loopback host (`127.0.0.1`, `localhost` or `[::1]`):

```bash
node frontend/scripts/lab-inp-measure.mjs --base-url http://127.0.0.1:4173 --out artifacts/performance/browser-lab/inp.json
node frontend/scripts/lab-navbar-map-measure.mjs --base-url http://127.0.0.1:4173 --out artifacts/performance/browser-lab/navbar-map.json
```

With the stack up (smoke; `k6` and Git Bash on `PATH`):

```bash
export API_BASE_URL=http://127.0.0.1:18000 WS_URL=ws://127.0.0.1:8083
export WS_LOAD_METRICS_URL=http://127.0.0.1:19108/metrics
export WS_LOAD_DISPOSABLE_TARGET_CONFIRMATION=I_UNDERSTAND_SYNTHETIC_DATA
OUT=artifacts/performance/ws-load
bash scripts/loadtest/run_scenario.sh --scenario steady_fanout --profile smoke \
  --run-id base-1 --project ue-wsload-base --sequence 1 --out-root $OUT/base
bash scripts/loadtest/run_scenario.sh --scenario steady_fanout --profile smoke \
  --run-id cand-1 --project ue-wsload-cand --sequence 1 --out-root $OUT/cand
uv run --frozen --no-sync python -m scripts.loadtest compare \
  --base $OUT/base --candidate $OUT/cand --out $OUT/compare-steady_fanout.json
uv run --frozen --no-sync python -m scripts.loadtest summarize $OUT/base \
  --out $OUT/summary-base.json --markdown $OUT/summary-base.md
bash scripts/loadtest/run_scenario.sh --project ue-wsload-base --teardown-only
bash scripts/loadtest/run_scenario.sh --project ue-wsload-cand --teardown-only
```

The base Compose file already publishes the backend on `127.0.0.1:8000`; the overlay adds the lab
port 18000. Neither goes through the gateway, so the gateway rate limiter does not apply.
Only the local stand is ever loaded. The preflight, the seeder, the probe, `ws_load.js` and
`run_scenario.sh` each accept `localhost`, 127.0.0.0/8 and `[::1]` only, written out in full and
without user info, follow no redirect and use no proxy. There is no switch that turns this off.

## 11. Recorded results

One run of the navbar and map recorder on 2026-12-23, with the application source and the script of
commit `e401bd502`: a production build served by `vite preview` on loopback, a mock backend with a
synthetic student and 24 news items, headless Chromium 1255 (the lockfile asks for 1259), Windows 11
on a shared development machine. No CPU or network throttling. Navbar viewports 1440 x 900 and
390 x 844; map button zoom at 1440 x 900, wheel and pinch zoom at both. These are not figures of a
deployed stack, and no gate reads them.

The INP record of that day is not listed: its script did not check that every click changed
something. INP will be measured again with the current script (CPU 4x, Slow 4G, 412 x 823).

| Record                                             | Value                       |
| -------------------------------------------------- | --------------------------- |
| Navbar CLS, 1440 px, whole scripted scroll         | 0.099                       |
| Navbar CLS, 390 px, whole scripted scroll          | 0.193 (above the 0.1 limit) |
| Longest frame gap while scrolling, 1440 and 390 px | 67 ms and 83 ms             |
| Long tasks at button, wheel and pinch zoom on map  | none of 50 ms or more       |

The 390 px shift is one record with mock data; it has not been reproduced on a real stack. No
WebSocket load run and no browser comparison between two commits has been recorded.
