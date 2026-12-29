package telemetry

import (
	"os"
	"strings"
	"testing"
)

func TestWSHubOmitsSentryIntegration(t *testing.T) {
	files := []string{
		"telemetry.go",
		"../../main.go",
		"../../pkg/config/config.go",
	}
	forbidden := []string{
		"github.com/getsentry/sentry-go",
		"InitSentry",
		"SentryDSN",
		"SENTRY_DSN",
	}

	for _, path := range files {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatalf("read %s: %v", path, err)
		}
		content := string(data)
		for _, token := range forbidden {
			if strings.Contains(content, token) {
				t.Errorf("%s must not reference %q", path, token)
			}
		}
	}
}
