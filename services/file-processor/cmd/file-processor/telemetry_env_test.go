package main

import (
	"context"
	"io"
	"log/slog"
	"os"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/file-processor/internal/config"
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
			name:        "defaults to file-processor when OTEL_SERVICE_NAME is unset",
			environment: "test",
			wantService: "file-processor",
		},
		{
			name:        "uses OTEL_SERVICE_NAME when set",
			envValue:    "custom-fp",
			setEnv:      true,
			environment: "staging",
			wantService: "custom-fp",
		},
		{
			name:        "falls back to file-processor when OTEL_SERVICE_NAME is whitespace",
			envValue:    "   ",
			setEnv:      true,
			environment: "test",
			wantService: "file-processor",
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
			t.Cleanup(func() {
				newOTLPTraceExporterFunc = origExporter
				newOTelResourceFunc = origResource
			})

			ctx := context.Background()
			logger := slog.New(slog.NewTextHandler(io.Discard, nil))
			tp, err := initTracer(ctx, &config.Config{
				OTLPEndpoint: "localhost:4317",
				Environment:  tc.environment,
				OTLPInsecure: tc.environment == "test",
			}, logger)
			require.NoError(t, err)
			require.NotNil(t, tp)
			t.Cleanup(func() {
				assert.NoError(t, tp.Shutdown(ctx))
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
}
