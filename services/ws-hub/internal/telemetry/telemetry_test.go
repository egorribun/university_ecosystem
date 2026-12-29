package telemetry

import (
	"context"
	"os"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/ws-hub/pkg/config"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/sdk/resource"
	semconv "go.opentelemetry.io/otel/semconv/v1.27.0"
)

func TestInitTracer(t *testing.T) {
	ctx := context.Background()
	cfg := &config.Config{
		Environment: "test",
	}

	tp, err := InitTracer(ctx, cfg)
	require.NoError(t, err)
	require.NotNil(t, tp)
	t.Cleanup(func() {
		_ = tp.Shutdown(ctx) //nolint:errcheck // test cleanup
	})
}

func TestInitTracer_ServiceNameFromEnv(t *testing.T) {
	origTP := otel.GetTracerProvider()
	origProp := otel.GetTextMapPropagator()

	cases := []struct {
		name        string
		envValue    string
		setEnv      bool
		environment string
		wantService string
	}{
		{
			name:        "defaults to ws-hub when OTEL_SERVICE_NAME is unset",
			environment: "test",
			wantService: "ws-hub",
		},
		{
			name:        "uses OTEL_SERVICE_NAME when set",
			envValue:    "custom-ws-hub",
			setEnv:      true,
			environment: "staging",
			wantService: "custom-ws-hub",
		},
		{
			name:        "falls back to ws-hub when OTEL_SERVICE_NAME is whitespace",
			envValue:    "   ",
			setEnv:      true,
			environment: "test",
			wantService: "ws-hub",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("OTEL_RESOURCE_ATTRIBUTES", "")
			require.NoError(t, os.Unsetenv("OTEL_RESOURCE_ATTRIBUTES"))
			if tc.setEnv {
				t.Setenv("OTEL_SERVICE_NAME", tc.envValue)
			} else {
				t.Setenv("OTEL_SERVICE_NAME", "")
				require.NoError(t, os.Unsetenv("OTEL_SERVICE_NAME"))
			}

			origNewResource := newTelemetryResourceFunc
			t.Cleanup(func() { newTelemetryResourceFunc = origNewResource })
			var gotRes *resource.Resource
			newTelemetryResourceFunc = func(
				ctx context.Context,
				opts ...resource.Option,
			) (*resource.Resource, error) {
				res, err := origNewResource(ctx, opts...)
				gotRes = res
				return res, err
			}

			ctx := context.Background()
			tp, err := InitTracer(ctx, &config.Config{Environment: tc.environment})
			require.NoError(t, err)
			require.NotNil(t, tp)
			t.Cleanup(func() {
				if shutdownErr := tp.Shutdown(ctx); shutdownErr != nil {
					t.Logf("tracer shutdown: %v", shutdownErr)
				}
			})
			t.Cleanup(func() {
				otel.SetTracerProvider(origTP)
				otel.SetTextMapPropagator(origProp)
			})

			require.NotNil(t, gotRes)
			serviceName, ok := gotRes.Set().Value(semconv.ServiceNameKey)
			require.True(t, ok)
			assert.Equal(t, tc.wantService, serviceName.AsString())

			envVal, envOK := gotRes.Set().Value(attribute.Key("environment"))
			require.True(t, envOK)
			assert.Equal(t, tc.environment, envVal.AsString())
		})
	}

	assert.True(t, otel.GetTracerProvider() == origTP, "global TracerProvider must be restored")
	assert.Equal(t, origProp, otel.GetTextMapPropagator(), "global TextMapPropagator must be restored")
}
