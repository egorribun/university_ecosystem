package hub

import (
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"
)

func TestUpgradeOriginIgnoresLegacyWSAllowedOriginsEnv(t *testing.T) {
	SetAllowedOrigins([]string{"https://allowed.example"})
	t.Cleanup(func() { SetAllowedOrigins(nil) })
	t.Setenv("WS_ALLOWED_ORIGINS", "https://legacy-env.example")

	if upgrader.CheckOrigin == nil {
		t.Fatal("upgrader.CheckOrigin must be configured")
	}

	cases := []struct {
		name   string
		origin string
		want   bool
	}{
		{name: "configured origin allowed", origin: "https://allowed.example", want: true},
		{name: "empty origin allowed", origin: "", want: true},
		{name: "legacy env origin rejected", origin: "https://legacy-env.example", want: false},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := httptest.NewRequest(http.MethodGet, "/ws", nil)
			if tc.origin != "" {
				req.Header.Set("Origin", tc.origin)
			}
			got := upgrader.CheckOrigin(req)
			if got != tc.want {
				t.Errorf("CheckOrigin(%q) = %v, want %v", tc.origin, got, tc.want)
			}
		})
	}

	handlersData, err := os.ReadFile("handlers.go")
	if err != nil {
		t.Fatalf("read handlers.go: %v", err)
	}
	if strings.Contains(string(handlersData), "WS_ALLOWED_ORIGINS") {
		t.Errorf("handlers.go must not contain WS_ALLOWED_ORIGINS")
	}

	const chartPath = "../../../../charts/university-ecosystem/templates/ws-hub-deployment.yaml"
	chartData, err := os.ReadFile(chartPath)
	if err != nil {
		t.Fatalf("read %s: %v", chartPath, err)
	}
	chartContent := string(chartData)
	if strings.Contains(chartContent, "WS_ALLOWED_ORIGINS") {
		t.Errorf("%s must not contain WS_ALLOWED_ORIGINS", chartPath)
	}
	if !strings.Contains(chartContent, "ALLOWED_ORIGINS") {
		t.Errorf("%s must still contain ALLOWED_ORIGINS", chartPath)
	}
}
