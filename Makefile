FRONTEND_DIR := $(CURDIR)/frontend
ENV_FILE ?= $(CURDIR)/.env

.PHONY: install backend-install frontend-install lint lint-backend lint-frontend backend-test frontend-test test backend-typecheck frontend-typecheck frontend-build frontend-dev backend-serve generate-api alembic-check compose-lint docker-build docker-up docker-down coverage test-quick clean go-test go-coverage go-test-gates helm-lint docker-lint sbom-local db-validate pre-commit-all renovate-config-validate test-trace-driven fast-preflight

install: backend-install frontend-install

backend-install:
	uv sync --frozen

frontend-install:
	npm ci --prefix $(FRONTEND_DIR)

lint: lint-backend lint-frontend

compose-lint:
	docker compose -f $(CURDIR)/docker-compose.yml config

lint-backend:
	pre-commit run --all-files

lint-frontend:
	npm run lint --prefix $(FRONTEND_DIR)
	npm run manifests:check --prefix $(FRONTEND_DIR)
	npm run format:check --prefix $(FRONTEND_DIR)

backend-test:
	mkdir -p artifacts/coverage/python
	uv run --frozen pytest --cov=app --cov=alembic/versions --cov-report=xml:coverage.xml --cov-report=json:artifacts/coverage/python/coverage.json --cov-report=term-missing --junitxml=pytest-report.xml

backend-typecheck:
	uv run --frozen mypy

frontend-test:
	npm run typecheck --prefix $(FRONTEND_DIR)
	npm run test:ci --prefix $(FRONTEND_DIR)

frontend-build:
	npm run build --prefix $(FRONTEND_DIR)

frontend-dev:
	npm run dev --prefix $(FRONTEND_DIR) -- --host 0.0.0.0 --port 5173

backend-serve:
	uv run --frozen uvicorn app.main:app --reload --host 0.0.0.0 --port 8000 --env-file $(ENV_FILE)

test: backend-test frontend-test go-test

test-trace-driven:
	@echo "Running trace-driven integration test..."
	RUN_INTEGRATION_TESTS=1 uv run --frozen pytest tests/integration/test_trace_driven.py -v

go-test:
	@echo "Running all Go tests with race detector..."
	cd services/gateway && go test -race ./...
	cd services/file-processor && go test -race ./...
	cd services/ws-hub && go test -race ./...
	cd services/cmd/uni-cli && go test -race ./...
	cd services/pkg/logging && go test -race ./...
	cd services/pkg/spiffe && go test -race ./...
	cd services/pkg/spicedb && go test -race ./...

go-coverage:
	pwsh -NoProfile -ExecutionPolicy Bypass -File $(CURDIR)/scripts/go-coverage-report.ps1

# MOD-W8-01 (audit 2026-07-06 Wave 8): Coverage gates for Go services.
# Runs each module's test suite with -coverprofile=coverage.out so the output
# interoperates directly with scripts/go-coverage-report.ps1 (`make go-coverage`).
go-test-gates:
	@for dir in services/gateway services/ws-hub services/file-processor services/cmd/uni-cli services/pkg/logging services/pkg/spiffe services/pkg/spicedb; do \
		echo "=== $$dir coverage gate ==="; \
		(cd "$$dir" && go test -race ./... -coverprofile=coverage.out -covermode=atomic) || exit 1; \
		go tool cover -func="$$dir/coverage.out" | tail -1; \
	done
	@echo "Coverage gates checked"

# Quick test without coverage (faster)
test-quick:
	uv run --frozen pytest -x -q

# Coverage report with HTML output
coverage:
	mkdir -p artifacts/coverage/python
	uv run --frozen pytest --cov=app --cov=alembic/versions --cov-report=html --cov-report=term --cov-report=xml:coverage.xml --cov-report=json:artifacts/coverage/python/coverage.json
	@echo "Coverage report: ./htmlcov/index.html"

# Compatibility alias: the MVP baseline requires PostgreSQL and is irreversible.
alembic-check: db-validate

generate-api:
	# Keep the tracked schema and propagate exporter failures before generation.
	uv run --frozen python -c "import json, os, pathlib, secrets; \
	os.environ.setdefault('ENVIRONMENT', 'testing'); \
	os.environ.setdefault('DATABASE_URL', 'sqlite+aiosqlite:///:memory:'); \
	os.environ.setdefault('SECRET_KEY', secrets.token_urlsafe(32)); \
	from app.main import app; \
	schema_path = pathlib.Path('frontend/openapi.json'); \
	schema_path.write_text( \
	    json.dumps(app.openapi(), indent=2, sort_keys=True) + '\n', \
	    encoding='utf-8')"

	# Use installed formatting tools only; do not fetch a missing dependency.
	cd "$(FRONTEND_DIR)" && npm exec --no -- prettier --write openapi.json
	npm run generate:api --prefix "$(FRONTEND_DIR)"

# Docker commands (routed through scripts/dc.sh to preserve ADR-042 storage guard)
docker-build:
	bash $(CURDIR)/scripts/dc.sh build

docker-up:
	bash $(CURDIR)/scripts/dc.sh up -d

docker-down:
	bash $(CURDIR)/scripts/dc.sh down

docker-logs:
	bash $(CURDIR)/scripts/dc.sh logs -f

# Cleanup artifacts
clean:
	find . -type d -name "__pycache__" -exec rm -rf {} + 2>/dev/null || true
	find . -type d -name ".pytest_cache" -exec rm -rf {} + 2>/dev/null || true
	find . -type d -name ".mypy_cache" -exec rm -rf {} + 2>/dev/null || true
	find . -type d -name ".ruff_cache" -exec rm -rf {} + 2>/dev/null || true
	rm -rf htmlcov .coverage coverage.xml
	rm -f services/*/coverage.out services/*/*/coverage.out services/gateway/gateway.out services/ws-hub/wshub.out services/file-processor/fp.out
	rm -rf $(FRONTEND_DIR)/dist $(FRONTEND_DIR)/node_modules/.cache

# Security check (run pip-audit and npm audit)
security-check:
	uv run --frozen pip-audit
	npm audit --prefix $(FRONTEND_DIR)

mutation-test:
	uv run --frozen mutmut run

# Kubernetes manifest validation: every raw manifest must parse as YAML.
k8s-lint:
	@echo "Validating Kubernetes manifests..."
	@uv run --frozen python -c "import pathlib, yaml; [list(yaml.safe_load_all(f.read_text(encoding='utf-8'))) for f in sorted(pathlib.Path('k8s').rglob('*.y*ml'))]"
	@echo "K8s manifests validated"

# Show test coverage summary
audit-metrics:
	@echo "=== Test Coverage ==="
	uv run --frozen pytest --cov=app --cov=alembic/versions --cov-report=term-missing -q --tb=no 2>&1 | tail -20
	@echo ""
	@echo "=== Code Stats ==="
	@find ./app -name "*.py" | wc -l | xargs echo "Python files:"
	@find $(FRONTEND_DIR)/src -name "*.tsx" -o -name "*.ts" | wc -l | xargs echo "TypeScript files:"

# Full verification (lint + typecheck + test)
verify-all: lint backend-typecheck frontend-test backend-test
	@echo "All verifications passed!"

# Fast local feedback for the high-signal pre-push checks.  The helper keeps
# all lanes independent, writes an ignored aggregate report, and fails closed
# when any lane cannot be launched, fails, or times out.
fast-preflight:
	uv run --frozen python scripts/fast_preflight.py

# MOD-W15-09 (audit 2026-03-23 Wave 15): Developer-facing quality gates
# that mirror what CI runs, so issues can be caught locally before push.

helm-lint:  ## Lint Helm charts (requires helm)
	helm dependency build charts/university-ecosystem
	helm lint charts/university-ecosystem --strict --set-string global.environment=development
	helm lint charts/revocation-store --strict
	helm lint charts/redis-compat --strict
	@echo "Helm lint passed."

docker-lint:  ## Lint Dockerfiles with hadolint (requires hadolint)
	@which hadolint > /dev/null 2>&1 || (echo "Install hadolint: https://github.com/hadolint/hadolint/releases" && exit 1)
	@find . -type f \( -name "Dockerfile" -o -name "Dockerfile.*" -o -name "*.Dockerfile" \) \
		-not -name "*.dockerignore" -not -path "*/node_modules/*" -not -path "*/.git/*" \
		-exec hadolint --ignore DL3008 --ignore DL3009 {} +
	@echo "Dockerfile lint passed."

sbom-local:  ## Generate SBOM locally and check for HIGH/CRITICAL CVEs (requires syft + grype)
	@which syft > /dev/null 2>&1 || (echo "Install syft: https://github.com/anchore/syft/releases" && exit 1)
	@which grype > /dev/null 2>&1 || (echo "Install grype: https://github.com/anchore/grype/releases" && exit 1)
	syft . -o spdx-json=sbom.spdx.json
	grype sbom:sbom.spdx.json --fail-on high
	@echo "SBOM scan passed — no HIGH/CRITICAL CVEs."

db-validate:  ## Validate the MVP baseline (upgrade head, then schema drift check) against test DB
	@echo "Running migration validation on test database..."
	DATABASE_URL=postgresql+asyncpg://test:test@localhost:5432/test_migration \
		ENVIRONMENT=test SECRET_KEY=ci-local-key \
		uv run alembic upgrade head
	DATABASE_URL=postgresql+asyncpg://test:test@localhost:5432/test_migration \
		ENVIRONMENT=test SECRET_KEY=ci-local-key \
		uv run alembic check
	@echo "Migration validation complete. The MVP baseline is irreversible; no downgrade step."

pre-commit-all:  ## Run pre-commit on all files (slow but thorough)
	pre-commit run --all-files

renovate-config-validate:
	pre-commit run renovate-config-validator --all-files

# Development mode - run backend and frontend
dev:
	@echo "Starting backend and frontend in development mode..."
	@echo "Backend: http://localhost:8000"
	@echo "Frontend: http://localhost:5173"
	@echo "Use Ctrl+C to stop"
	@$(MAKE) -j2 backend-serve frontend-dev

# Help target
help:
	@echo "Available targets:"
	@echo "  install        - Install all dependencies"
	@echo "  lint           - Run all linters"
	@echo "  test           - Run all tests"
	@echo "  test-quick     - Quick test without coverage"
	@echo "  coverage       - Generate HTML coverage report"
	@echo "  dev            - Start dev servers (backend + frontend)"
	@echo "  docker-up      - Start Docker containers"
	@echo "  docker-down    - Stop Docker containers"
	@echo "  security-check - Run security audits"
	@echo "  k8s-lint       - Validate Kubernetes manifests"
	@echo "  verify-all     - Full verification suite"
	@echo "  fast-preflight - Parallel typecheck, lint, harness and focused contracts"
	@echo "  clean          - Remove build artifacts"
