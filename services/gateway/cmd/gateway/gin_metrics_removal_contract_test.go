package main

import (
	"errors"
	"os"
	"strings"
	"testing"
)

func TestGatewayOmitsLegacyGinRequestMetrics(t *testing.T) {
	const legacyMetricsPath = "../../middleware/metrics.go"
	if _, err := os.Stat(legacyMetricsPath); !errors.Is(err, os.ErrNotExist) {
		if err == nil {
			t.Errorf("%s must not exist", legacyMetricsPath)
		} else {
			t.Errorf("stat %s: %v", legacyMetricsPath, err)
		}
	}

	data, err := os.ReadFile("main.go")
	if err != nil {
		t.Fatalf("read main.go: %v", err)
	}
	if strings.Contains(string(data), "RequestMetrics") {
		t.Errorf("main.go must not call RequestMetrics")
	}
}
