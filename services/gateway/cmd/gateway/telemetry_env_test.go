package main

import (
	"context"
	"os"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/gateway/internal/config"
	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/exporters/otlp/otlptrace/otlptracegrpc"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	semconv "go.opentelemetry.io/otel/semconv/v1.27.0"
)

type noopSpanExporter struct{}

func (noopSpanExporter) ExportSpans(context.Context, []sdktrace.ReadOnlySpan) error {
	return nil
}

func (noopSpanExporter) Shutdown(context.Context) error {
	return nil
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
			name:        "defaults to gateway when OTEL_SERVICE_NAME is unset",
			environment: "test",
			wantService: "gateway",
		},
		{
			name:        "uses OTEL_SERVICE_NAME when set",
			envValue:    "custom-gateway",
			setEnv:      true,
			environment: "staging",
			wantService: "custom-gateway",
		},
		{
			name:        "falls back to gateway when OTEL_SERVICE_NAME is whitespace",
			envValue:    "   ",
			setEnv:      true,
			environment: "test",
			wantService: "gateway",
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

			hooksMu.Lock()
			origExporter := newOTLPTraceExporterFunc
			origResource := newOTelResourceFunc
			var gotRes *resource.Resource
			newOTLPTraceExporterFunc = func(
				context.Context,
				...otlptracegrpc.Option,
			) (sdktrace.SpanExporter, error) {
				return noopSpanExporter{}, nil
			}
			newOTelResourceFunc = func(
				ctx context.Context,
				opts ...resource.Option,
			) (*resource.Resource, error) {
				res, err := origResource(ctx, opts...)
				gotRes = res
				return res, err
			}
			hooksMu.Unlock()
			t.Cleanup(func() {
				hooksMu.Lock()
				newOTLPTraceExporterFunc = origExporter
				newOTelResourceFunc = origResource
				hooksMu.Unlock()
			})

			ctx := context.Background()
			tp, err := initTracer(ctx, &config.Config{
				OtelEndpoint: "localhost:4317",
				Environment:  tc.environment,
			})
			require.NoError(t, err)
			require.NotNil(t, tp)
			t.Cleanup(func() {
				assert.NoError(t, tp.Shutdown(ctx))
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
