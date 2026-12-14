"""Gateway readiness is the real file-processor health RPC behind a dependency gate."""

from __future__ import annotations

from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
GATEWAY_MAIN = ROOT / "services/gateway/cmd/gateway/main.go"
HANDLERS = ROOT / "services/gateway/internal/handlers/handlers.go"


def test_the_dependency_gate_is_registered_before_the_readiness_routes() -> None:
    main = GATEWAY_MAIN.read_text(encoding="utf-8")
    gate = 'public.Use(handlers.ReadinessGate("/health/ready", readinessChecks...))'
    routes = (
        'public.GET("/health/ready", handlers.ReadinessHandler(nil, 2*time.Second))',
        'public.GET("/health/ready", handlers.ReadinessHandler(grpc_health_v1.NewHealthClient(grpcConn), 2*time.Second))',
    )

    assert main.count(gate) == 1
    assert all(main.index(gate) < main.index(route) for route in routes)
    assert 'Name: "rate_limit_redis"' in main
    assert 'Name: "revocation_redis"' in main


def test_the_readiness_handler_stays_the_bare_file_processor_health_probe() -> None:
    handlers = HANDLERS.read_text(encoding="utf-8")
    handler = handlers.split("func ReadinessHandler(", 1)[1].split("\n}\n", 1)[0]

    assert handler.startswith(
        "client fileProcessorHealthChecker, timeout time.Duration) gin.HandlerFunc"
    )
    assert 'Service: "file_processor.v1.FileProcessingService"' in handler
    assert "HealthCheckResponse_SERVING" in handler


def test_the_gate_answers_only_for_its_own_route_and_reports_the_degraded_names() -> (
    None
):
    handlers = HANDLERS.read_text(encoding="utf-8")
    gate = handlers.split("func ReadinessGate(", 1)[1].split("\n}\n", 1)[0]

    assert "c.FullPath() != path" in gate
    assert "c.AbortWithStatusJSON(http.StatusServiceUnavailable" in gate
    assert '"degraded": degraded' in gate
