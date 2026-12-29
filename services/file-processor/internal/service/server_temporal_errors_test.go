package service

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"log/slog"
	"net"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	pb "github.com/university-ecosystem/core/gen/go/file_processor/v1"
	"go.temporal.io/api/serviceerror"
	"go.temporal.io/sdk/client"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestProcessFile_MapsTemporalStartErrors(t *testing.T) {
	req := &pb.ProcessFileRequest{
		Id:        "job-temporal-err",
		Type:      "image_resize",
		SourceKey: "input/image.png",
		DestKey:   "output/resized.png",
	}

	mappedCases := []struct {
		name         string
		execErr      error
		expiredCtx   bool
		wantCode     codes.Code
		wantMessage  string
		forbidSubstr []string
	}{
		{
			name:         "dial_econnrefused",
			execErr:      &net.OpError{Op: "dial", Net: "tcp", Err: syscall.ECONNREFUSED},
			wantCode:     codes.Unavailable,
			wantMessage:  "temporal unavailable",
			forbidSubstr: []string{"127.0.0.1", "10.0.0.9", "dial", "refused"},
		},
		{
			name:         "dial_op_error_with_address",
			execErr:      &net.OpError{Op: "dial", Net: "tcp", Err: errors.New("dial tcp 10.0.0.9:7233: connect: connection refused")},
			wantCode:     codes.Unavailable,
			wantMessage:  "temporal unavailable",
			forbidSubstr: []string{"10.0.0.9", "7233", "dial", "refused", "connect"},
		},
		{
			name:         "wrapped_serviceerror_unavailable_with_dial_text",
			execErr:      fmt.Errorf("failed reaching server: %w", serviceerror.NewUnavailable(`connection error: desc = "transport: Error while dialing: dial tcp 127.0.0.1:58336: connectex: refused"`)),
			wantCode:     codes.Unavailable,
			wantMessage:  "temporal unavailable",
			forbidSubstr: []string{"127.0.0.1", "58336", "dial", "refused", "connectex"},
		},
		{
			name:         "direct_serviceerror_unavailable",
			execErr:      serviceerror.NewUnavailable("temporal down at 10.0.0.9:7233"),
			wantCode:     codes.Unavailable,
			wantMessage:  "temporal unavailable",
			forbidSubstr: []string{"10.0.0.9", "7233", "temporal down"},
		},
		{
			name:         "wrapped_grpc_unavailable",
			execErr:      fmt.Errorf("failed reaching server: %w", status.Error(codes.Unavailable, "dial tcp 10.0.0.9:7233")),
			wantCode:     codes.Unavailable,
			wantMessage:  "temporal unavailable",
			forbidSubstr: []string{"10.0.0.9", "7233", "dial"},
		},
		{
			name:         "serviceerror_resource_exhausted",
			execErr:      &serviceerror.ResourceExhausted{Message: "rps limit on 10.0.0.9:7233"},
			wantCode:     codes.ResourceExhausted,
			wantMessage:  "temporal resource exhausted",
			forbidSubstr: []string{"10.0.0.9", "7233", "rps", "limit"},
		},
		{
			name:         "grpc_resource_exhausted",
			execErr:      status.Error(codes.ResourceExhausted, "rps exceeded on 10.0.0.9:7233"),
			wantCode:     codes.ResourceExhausted,
			wantMessage:  "temporal resource exhausted",
			forbidSubstr: []string{"10.0.0.9", "7233", "rps", "exceeded"},
		},
		{
			name:         "direct_serviceerror_deadline_exceeded",
			execErr:      serviceerror.NewDeadlineExceeded("rpc deadline exceeded on 10.0.0.9:7233"),
			wantCode:     codes.DeadlineExceeded,
			wantMessage:  "temporal unavailable: workflow start timed out",
			forbidSubstr: []string{"10.0.0.9", "7233", "rpc deadline"},
		},
		{
			name:         "wrapped_serviceerror_deadline_exceeded",
			execErr:      fmt.Errorf("failed reaching server: %w", serviceerror.NewDeadlineExceeded("context deadline exceeded while waiting for connections to become ready")),
			wantCode:     codes.DeadlineExceeded,
			wantMessage:  "temporal unavailable: workflow start timed out",
			forbidSubstr: []string{"waiting for connections", "failed reaching server"},
		},
		{
			name:         "grpc_deadline_exceeded",
			execErr:      status.Error(codes.DeadlineExceeded, "deadline on 10.0.0.9:7233"),
			wantCode:     codes.DeadlineExceeded,
			wantMessage:  "temporal unavailable: workflow start timed out",
			forbidSubstr: []string{"10.0.0.9", "7233"},
		},
		{
			name:         "context_deadline_exceeded",
			execErr:      context.DeadlineExceeded,
			wantCode:     codes.DeadlineExceeded,
			wantMessage:  "temporal unavailable: workflow start timed out",
			forbidSubstr: []string{"10.0.0.9", "dial"},
		},
		{
			name:         "wrapped_context_deadline_exceeded",
			execErr:      fmt.Errorf("dial tcp 10.0.0.9:7233: %w", context.DeadlineExceeded),
			wantCode:     codes.DeadlineExceeded,
			wantMessage:  "temporal unavailable: workflow start timed out",
			forbidSubstr: []string{"10.0.0.9", "7233", "dial"},
		},
		{
			name:         "expired_caller_context_with_opaque_error",
			execErr:      errors.New("failed reaching server: transport stalled on 10.0.0.9:7233"),
			expiredCtx:   true,
			wantCode:     codes.DeadlineExceeded,
			wantMessage:  "temporal unavailable: workflow start timed out",
			forbidSubstr: []string{"10.0.0.9", "7233", "stalled", "failed reaching server"},
		},
	}

	for _, tc := range mappedCases {
		t.Run(tc.name, func(t *testing.T) {
			s := &Server{
				TemporalClient: &mockTemporalClient{
					executeFunc: func(context.Context, client.StartWorkflowOptions, interface{}, ...interface{}) (client.WorkflowRun, error) {
						return nil, tc.execErr
					},
				},
			}
			ctx := context.Background()
			if tc.expiredCtx {
				var cancel context.CancelFunc
				ctx, cancel = context.WithDeadline(ctx, time.Now().Add(-time.Second))
				defer cancel()
			}

			_, err := s.ProcessFile(ctx, req)
			require.Error(t, err)
			st, ok := status.FromError(err)
			require.True(t, ok, "expected gRPC status error, got %T: %v", err, err)
			assert.Equal(t, tc.wantCode, st.Code())
			assert.Equal(t, tc.wantMessage, st.Message())
			for _, forbidden := range tc.forbidSubstr {
				assert.NotContains(t, st.Message(), forbidden)
			}
		})
	}

	unmappedCases := []struct {
		name        string
		execErr     error
		wantCode    codes.Code
		wantMessage string
	}{
		{
			name:        "serviceerror_internal",
			execErr:     serviceerror.NewInternal("internal failure"),
			wantCode:    codes.Internal,
			wantMessage: "failed to start workflow",
		},
		{
			name:        "serviceerror_invalid_argument",
			execErr:     serviceerror.NewInvalidArgument("invalid workflow options"),
			wantCode:    codes.Internal,
			wantMessage: "failed to start workflow",
		},
		{
			name:        "dial_canceled",
			execErr:     &net.OpError{Op: "dial", Net: "tcp", Err: context.Canceled},
			wantCode:    codes.Canceled,
			wantMessage: "workflow start canceled",
		},
		{
			name:        "generic_error",
			execErr:     errors.New("unexpected workflow error"),
			wantCode:    codes.Internal,
			wantMessage: "failed to start workflow",
		},
	}

	for _, tc := range unmappedCases {
		t.Run("unmapped_"+tc.name, func(t *testing.T) {
			s := &Server{
				TemporalClient: &mockTemporalClient{
					executeFunc: func(context.Context, client.StartWorkflowOptions, interface{}, ...interface{}) (client.WorkflowRun, error) {
						return nil, tc.execErr
					},
				},
			}

			_, err := s.ProcessFile(context.Background(), req)
			require.Error(t, err)
			st, ok := status.FromError(err)
			require.True(t, ok, "expected gRPC status error, got %T: %v", err, err)
			assert.Equal(t, tc.wantCode, st.Code())
			assert.Equal(t, tc.wantMessage, st.Message())
			assert.NotErrorIs(t, err, tc.execErr)
			assert.NotContains(t, err.Error(), tc.execErr.Error())
		})
	}
}

func TestProcessFile_RealLazyClientConnectionRefusedAndDeadline(t *testing.T) {
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	require.NoError(t, err)
	addr := listener.Addr().String()
	require.NoError(t, listener.Close())

	tc, err := client.NewLazyClient(client.Options{HostPort: addr})
	require.NoError(t, err)
	t.Cleanup(tc.Close)

	s := &Server{TemporalClient: tc}
	req := &pb.ProcessFileRequest{
		Id:        "job-real-lazy",
		Type:      "image_resize",
		SourceKey: "input/image.png",
		DestKey:   "output/resized.png",
	}

	t.Run("closed_loopback", func(t *testing.T) {
		_, callErr := s.ProcessFile(context.Background(), req)
		require.Error(t, callErr)
		st, ok := status.FromError(callErr)
		require.True(t, ok, "expected gRPC status error, got %T: %v", callErr, callErr)
		assert.Equal(t, codes.Unavailable, st.Code())
		assert.Equal(t, "temporal unavailable", st.Message())
		assert.NotContains(t, st.Message(), "127.0.0.1")
		assert.NotContains(t, st.Message(), "dial")
	})

	t.Run("expired_deadline", func(t *testing.T) {
		expiredCtx, cancel := context.WithDeadline(context.Background(), time.Now().Add(-time.Second))
		defer cancel()

		_, callErr := s.ProcessFile(expiredCtx, req)
		require.Error(t, callErr)
		st, ok := status.FromError(callErr)
		require.True(t, ok, "expected gRPC status error, got %T: %v", callErr, callErr)
		assert.Equal(t, codes.DeadlineExceeded, st.Code())
		assert.Equal(t, "temporal unavailable: workflow start timed out", st.Message())
		assert.NotContains(t, st.Message(), "127.0.0.1")
		assert.NotContains(t, st.Message(), "dial")
	})
}

func TestProcessFile_MappedTemporalFailuresPreserveCapabilityAndAlreadyStarted(t *testing.T) {
	cases := []struct {
		name     string
		execErr  error
		wantCode codes.Code
	}{
		{name: "unavailable", execErr: serviceerror.NewUnavailable("down"), wantCode: codes.Unavailable},
		{name: "resource_exhausted", execErr: &serviceerror.ResourceExhausted{Message: "limited"}, wantCode: codes.ResourceExhausted},
		{name: "deadline_exceeded", execErr: serviceerror.NewDeadlineExceeded("timeout"), wantCode: codes.DeadlineExceeded},
		{name: "dial_refused", execErr: &net.OpError{Op: "dial", Net: "tcp", Err: syscall.ECONNREFUSED}, wantCode: codes.Unavailable},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			req := capabilityRequest()
			registry := pb.NewCapabilityReplayRegistry(4)
			now := time.Now().UTC()
			attempts := 0
			s := &Server{
				CapabilitySecret:  []byte(capabilityKey),
				RequireCapability: true,
				ReplayGuard:       registry,
				Now:               func() time.Time { return now },
				TemporalClient: &mockTemporalClient{
					executeFunc: func(context.Context, client.StartWorkflowOptions, interface{}, ...interface{}) (client.WorkflowRun, error) {
						attempts++
						if attempts == 1 {
							return nil, tc.execErr
						}
						return &mockWorkflowRun{id: "retried-after-failure"}, nil
					},
				},
			}
			ctx := capabilityContextAt(t, req, "u-1", "session-1", now)

			_, err := s.ProcessFile(ctx, req)
			require.Error(t, err)
			assert.Equal(t, tc.wantCode, status.Code(err))

			resp, err := s.ProcessFile(ctx, req)
			require.NoError(t, err)
			assert.Equal(t, "retried-after-failure", resp.JobId)
			assert.Equal(t, 2, attempts)

			accepted, replayErr := registry.ConsumeAt(
				context.Background(),
				"nonce-capability-123",
				now.Add(5*time.Minute),
				now,
			)
			require.NoError(t, replayErr)
			assert.False(t, accepted, "successful retry must record the capability after workflow start")
		})
	}

	t.Run("already_started_stays_success", func(t *testing.T) {
		req := capabilityRequest()
		s := &Server{
			TemporalClient: &mockTemporalClient{
				executeFunc: func(context.Context, client.StartWorkflowOptions, interface{}, ...interface{}) (client.WorkflowRun, error) {
					return nil, serviceerror.NewWorkflowExecutionAlreadyStarted("already started", "req", "run")
				},
			},
		}

		resp, err := s.ProcessFile(context.Background(), req)
		require.NoError(t, err)
		require.NotNil(t, resp)
		assert.True(t, resp.Success)
		assert.Equal(t, "file-process-"+req.Id, resp.JobId)
	})
}

// The gateway logs an outage as a warning with the status code only, and nothing
// else logs a request here: the cause has to be written where it is known.
func TestWorkflowStartOutageIsLoggedAsAnErrorWithoutItsText(t *testing.T) {
	const private = "zz-token=secret user-file.png 10.0.0.9:7233"
	cases := []struct {
		name   string
		err    error
		code   string
		reason string
	}{
		{"unavailable", serviceerror.NewUnavailable(private), "Unavailable", "unavailable"},
		{"connect", &net.OpError{Op: "dial", Net: "tcp", Err: errors.New(private)}, "Unavailable", "connect"},
		{"dns", &net.OpError{Op: "dial", Net: "tcp", Err: &net.DNSError{Err: private, Name: private}}, "Unavailable", "dns"},
		{"timeout", fmt.Errorf("%s: %w", private, context.DeadlineExceeded), "DeadlineExceeded", "timeout"},
		{"exhausted", &serviceerror.ResourceExhausted{Message: private}, "ResourceExhausted", "resource_exhausted"},
		// Caller cancellation is not logged; unhandled errors are logged as sanitized statuses.
		{"caller_left", context.Canceled, "", ""},
		{"other", errors.New(private), "Internal", "internal"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			var output bytes.Buffer
			previous, writer, flags := slog.Default(), log.Writer(), log.Flags()
			slog.SetDefault(slog.New(slog.NewJSONHandler(&output, nil)))
			t.Cleanup(func() {
				slog.SetDefault(previous)
				log.SetOutput(writer)
				log.SetFlags(flags)
			})

			require.Error(t, mapWorkflowStartError(t.Context(), tc.err))
			if tc.code == "" {
				assert.Empty(t, output.String())
				return
			}

			var record map[string]any
			require.NoError(t, json.Unmarshal(output.Bytes(), &record), "one record: %s", output.String())
			assert.Equal(t, "ERROR", record["level"])
			assert.Equal(t, "temporal workflow start failed", record["msg"])
			assert.Equal(t, tc.code, record["grpc_code"])
			assert.Equal(t, tc.reason, record["error_reason"])
			assert.Equal(t, fmt.Sprintf("%T", tc.err), record["error_type"])
			for _, word := range strings.Fields(private) {
				assert.NotContains(t, output.String(), word)
			}
		})
	}
}
