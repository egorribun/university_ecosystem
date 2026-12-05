#!/bin/bash
# scripts/run-docker-visual-tests.sh
# Checks or regenerates the Linux baselines (*-chromium-linux.png) of
# frontend/tests/e2e/visual.spec.ts in the official Playwright container,
# mirroring .github/workflows/visual-baselines-linux.yml.
#
# The checkout is bind-mounted at /work, but frontend/node_modules lives in a
# named Docker volume and the repository-root node_modules is masked, so host
# (for example Windows) modules and native binaries are never used. npm ci
# installs the locked dependencies inside the container on every run.
#
#   scripts/run-docker-visual-tests.sh            # check the Linux baselines
#   scripts/run-docker-visual-tests.sh --update   # rewrite differing Linux baselines
#
# Inside the Linux container Playwright writes only *-chromium-linux.png
# snapshots. The run also writes frontend/dist, frontend/test-results and
# frontend/playwright-report. Remove the dependency volume with
# `docker volume rm university-ecosystem-visual-node-modules`.

set -euo pipefail

UPDATE_ARGS=()
while [[ "$#" -gt 0 ]]; do
    case $1 in
        --update|-u) UPDATE_ARGS=(--update-snapshots) ;;
        *) echo "Unknown parameter passed: $1" >&2; exit 1 ;;
    esac
    shift
done

ROOT=$(git rev-parse --show-toplevel)
cd "$ROOT"

if ! command -v docker &> /dev/null; then
    echo "Error: docker is not installed or not in PATH." >&2
    exit 1
fi

IMAGE=mcr.microsoft.com/playwright:v1.65.1-noble@sha256:1507cbfc550a63a6b7396791ca4f00df17beb56342d2447b3f106c306f525579
NODE_MODULES_VOLUME="university-ecosystem-visual-node-modules"
DOCKER_RUN=(
    run --rm --init --ipc=host
    -v "$ROOT:/work"
    --mount "type=tmpfs,destination=/work/node_modules"
    -v "$NODE_MODULES_VOLUME:/work/frontend/node_modules"
    -w /work/frontend
    -e CI=true
    -e VISUAL_LINUX_E2E=true
    -e SKIP_WASM_BUILD=1
    -e NODE_OPTIONS=--dns-result-order=ipv4first
    -e ROLLDOWN_WORKER_THREADS=2
    -e FRONTEND_BUILD_MAX_RSS_MB=2048
    -e FRONTEND_BUILD_MAX_OLD_SPACE_MB=1536
    "$IMAGE"
)

# Git Bash on Windows would otherwise rewrite the container paths above.
export MSYS_NO_PATHCONV=1

echo "Installing locked dependencies in the Playwright container (v1.65.1-noble)..."
docker "${DOCKER_RUN[@]}" npm ci --no-audit --no-fund

echo "Running the Linux visual snapshot suite..."
docker "${DOCKER_RUN[@]}" npx playwright test tests/e2e/visual.spec.ts \
    --project=chromium --reporter=list,html ${UPDATE_ARGS[@]+"${UPDATE_ARGS[@]}"}

echo "Visual command finished. Review frontend/playwright-report and the changed *-chromium-linux.png files."
