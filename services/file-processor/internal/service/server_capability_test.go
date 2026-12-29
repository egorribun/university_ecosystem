package service

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	pb "github.com/university-ecosystem/core/gen/go/file_processor/v1"
	"github.com/university-ecosystem/file-processor/internal/workflow"
	"go.temporal.io/api/serviceerror"
	"go.temporal.io/sdk/client"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/metadata"
	"google.golang.org/grpc/status"
	"google.golang.org/protobuf/proto"
)

var capabilityKey = strings.Repeat("k", 32)

func capabilityRequest() *pb.ProcessFileRequest {
	return &pb.ProcessFileRequest{
		Id:        "job-capability-1",
		Type:      "image_resize",
		SourceKey: "users/u-1/source.png",
		DestKey:   "users/u-1/dest.png",
		Options:   map[string]string{"width": "100"},
	}
}

func capabilityContext(t *testing.T, req *pb.ProcessFileRequest, user, session string) context.Context {
	t.Helper()
	return capabilityContextAt(t, req, user, session, time.Unix(1_700_000_000, 0))
}

func mintTestCapability(secret []byte, claims pb.ProcessingCapabilityClaims) string {
	encode := func(value string) string { return base64.RawURLEncoding.EncodeToString([]byte(value)) }
	payload := strings.Join([]string{
		"v1",
		encode(claims.ID), encode(claims.Type), encode(claims.SourceKey),
		encode(claims.DestKey), encode(claims.UserID), encode(claims.SessionID),
		encode(claims.TenantID), fmt.Sprintf("%d", claims.ExpiresAt), encode(claims.Nonce),
	}, ".")
	mac := hmac.New(sha256.New, secret)
	mac.Write([]byte("university-ecosystem/file-processing-capability/v1"))
	mac.Write([]byte{0})
	mac.Write([]byte(payload))
	return payload + "." + hex.EncodeToString(mac.Sum(nil))
}

func capabilityContextAt(t *testing.T, req *pb.ProcessFileRequest, user, session string, now time.Time) context.Context {
	t.Helper()
	token := mintTestCapability([]byte(capabilityKey), pb.ProcessingCapabilityClaims{
		ID:        req.Id,
		Type:      req.Type,
		SourceKey: req.SourceKey,
		DestKey:   req.DestKey,
		UserID:    user,
		SessionID: session,
		ExpiresAt: now.Add(5 * time.Minute).Unix(),
		Nonce:     "nonce-capability-123",
	})
	ctx := metadata.NewIncomingContext(context.Background(), metadata.Pairs(
		strings.ToLower(pb.ProcessingCapabilityHeader), token,
	))
	return pb.WithProcessingIdentity(ctx, pb.ProcessingIdentity{UserID: user, SessionID: session})
}

func TestProcessFile_RequiresOwnerBoundCapability(t *testing.T) {
	called := false
	server := &Server{
		CapabilitySecret:  []byte(capabilityKey),
		RequireCapability: true,
		Now:               func() time.Time { return time.Unix(1_700_000_000, 0) },
		TemporalClient: &mockTemporalClient{executeFunc: func(context.Context, client.StartWorkflowOptions, interface{}, ...interface{}) (client.WorkflowRun, error) {
			called = true
			return &mockWorkflowRun{id: "unexpected"}, nil
		}},
	}
	_, err := server.ProcessFile(context.Background(), capabilityRequest())
	require.Error(t, err)
	assert.Equal(t, codes.PermissionDenied, status.Code(err))
	assert.False(t, called, "Temporal must not run without a capability")
}

func TestProcessFile_AcceptsMatchingCapabilityAndPropagatesProof(t *testing.T) {
	var captured interface{}
	req := capabilityRequest()
	server := &Server{
		CapabilitySecret:  []byte(capabilityKey),
		RequireCapability: true,
		Now:               func() time.Time { return time.Unix(1_700_000_000, 0) },
		TemporalClient: &mockTemporalClient{executeFunc: func(_ context.Context, _ client.StartWorkflowOptions, _ interface{}, args ...interface{}) (client.WorkflowRun, error) {
			require.Len(t, args, 1)
			captured = args[0]
			return &mockWorkflowRun{id: "accepted"}, nil
		}},
	}
	response, err := server.ProcessFile(capabilityContext(t, req, "u-1", "session-1"), req)
	require.NoError(t, err)
	assert.Equal(t, "accepted", response.JobId)
	job, ok := captured.(workflow.ProcessJob)
	require.True(t, ok)
	assert.Empty(t, job.Capability, "bearer capabilities must not enter Temporal history")
	assert.Equal(t, req.SourceKey, job.SourceKey)
	assert.Equal(t, req.DestKey, job.DestKey)
}

func TestProcessFile_RejectsCapabilityIdentityMismatch(t *testing.T) {
	req := capabilityRequest()
	server := &Server{
		CapabilitySecret:  []byte(capabilityKey),
		RequireCapability: true,
		Now:               func() time.Time { return time.Unix(1_700_000_000, 0) },
		TemporalClient:    &mockTemporalClient{},
	}
	_, err := server.ProcessFile(capabilityContext(t, req, "u-1", "session-1"), func() *pb.ProcessFileRequest {
		copyReq := proto.Clone(req).(*pb.ProcessFileRequest)
		copyReq.DestKey = "users/u-1/other.png"
		return copyReq
	}())
	require.Error(t, err)
	assert.Equal(t, codes.PermissionDenied, status.Code(err))
}

func TestProcessFile_RejectsMissingCapabilityMetadata(t *testing.T) {
	req := capabilityRequest()
	ctx := pb.WithProcessingIdentity(context.Background(), pb.ProcessingIdentity{
		UserID: "u-1", SessionID: "session-1",
	})
	server := &Server{
		CapabilitySecret:  []byte(capabilityKey),
		RequireCapability: true,
		Now:               func() time.Time { return time.Unix(1_700_000_000, 0) },
		TemporalClient:    &mockTemporalClient{},
	}
	_, err := server.ProcessFile(ctx, req)
	require.Error(t, err)
	assert.Equal(t, codes.PermissionDenied, status.Code(err))
}

func TestProcessFile_RejectsInvalidCapabilitySignature(t *testing.T) {
	req := capabilityRequest()
	ctx := capabilityContext(t, req, "u-1", "session-1")
	ctx = metadata.NewIncomingContext(ctx, metadata.Pairs(
		strings.ToLower(pb.ProcessingCapabilityHeader), "not-a-capability",
	))
	server := &Server{
		CapabilitySecret:  []byte(capabilityKey),
		RequireCapability: true,
		TemporalClient:    &mockTemporalClient{},
	}
	_, err := server.ProcessFile(ctx, req)
	require.Error(t, err)
	assert.Equal(t, codes.PermissionDenied, status.Code(err))
}

func TestProcessFile_RejectsNonCanonicalCapabilityRequest(t *testing.T) {
	canonicalReq := capabilityRequest()
	ctx := capabilityContext(t, canonicalReq, "u-1", "session-1")
	nonCanonicalReq := proto.Clone(canonicalReq).(*pb.ProcessFileRequest)
	nonCanonicalReq.SourceKey = "users/u-1/./source.png"
	server := &Server{
		CapabilitySecret:  []byte(capabilityKey),
		RequireCapability: true,
		Now:               func() time.Time { return time.Unix(1_700_000_000, 0) },
		TemporalClient:    &mockTemporalClient{},
	}
	_, err := server.ProcessFile(ctx, nonCanonicalReq)
	require.Error(t, err)
	assert.Equal(t, codes.InvalidArgument, status.Code(err))
}

func TestProcessFile_UsesWallClockWhenNowHookIsNil(t *testing.T) {
	req := capabilityRequest()
	server := &Server{
		CapabilitySecret:  []byte(capabilityKey),
		RequireCapability: true,
		TemporalClient: &mockTemporalClient{executeFunc: func(context.Context, client.StartWorkflowOptions, interface{}, ...interface{}) (client.WorkflowRun, error) {
			return &mockWorkflowRun{id: "wall-clock-accepted"}, nil
		}},
	}
	response, err := server.ProcessFile(capabilityContextAt(t, req, "u-1", "session-1", time.Now().UTC()), req)
	require.NoError(t, err)
	assert.Equal(t, "wall-clock-accepted", response.JobId)
}

func TestProcessFile_RejectsCapabilityReplayAcrossRequests(t *testing.T) {
	req := capabilityRequest()
	registry := pb.NewCapabilityReplayRegistry(4)
	calls := 0
	now := time.Now().UTC()
	server := &Server{
		CapabilitySecret:  []byte(capabilityKey),
		RequireCapability: true,
		ReplayGuard:       registry,
		Now:               func() time.Time { return now },
		TemporalClient: &mockTemporalClient{executeFunc: func(_ context.Context, options client.StartWorkflowOptions, _ interface{}, _ ...interface{}) (client.WorkflowRun, error) {
			calls++
			assert.Equal(t, "file-process-"+req.Id, options.ID)
			if calls > 1 {
				return nil, serviceerror.NewWorkflowExecutionAlreadyStarted("already started", "request", "run")
			}
			return &mockWorkflowRun{id: "replay-guarded"}, nil
		}},
	}
	ctx := capabilityContextAt(t, req, "u-1", "session-1", now)
	_, err := server.ProcessFile(ctx, req)
	require.NoError(t, err)
	response, err := server.ProcessFile(ctx, req)
	require.NoError(t, err)
	require.NotNil(t, response)
	require.Equal(t, "file-process-"+req.Id, response.JobId)
	require.True(t, response.Success)
	require.Equal(t, 2, calls, "Temporal deterministic workflow ID is the replay authority")
}

func TestProcessFile_TemporalFailureDoesNotBurnCapability(t *testing.T) {
	req := capabilityRequest()
	registry := pb.NewCapabilityReplayRegistry(4)
	now := time.Now().UTC()
	attempts := 0
	server := &Server{
		CapabilitySecret:  []byte(capabilityKey),
		RequireCapability: true,
		ReplayGuard:       registry,
		Now:               func() time.Time { return now },
		TemporalClient: &mockTemporalClient{executeFunc: func(context.Context, client.StartWorkflowOptions, interface{}, ...interface{}) (client.WorkflowRun, error) {
			attempts++
			if attempts == 1 {
				return nil, errors.New("temporal unavailable")
			}
			return &mockWorkflowRun{id: "retried-after-temporal-failure"}, nil
		}},
	}
	ctx := capabilityContextAt(t, req, "u-1", "session-1", now)
	_, err := server.ProcessFile(ctx, req)
	require.Error(t, err)
	_, err = server.ProcessFile(ctx, req)
	require.NoError(t, err)
	require.Equal(t, 2, attempts)
	accepted, replayErr := registry.ConsumeAt(
		context.Background(),
		"nonce-capability-123",
		now.Add(5*time.Minute),
		now,
	)
	require.NoError(t, replayErr)
	require.False(t, accepted, "successful retry must record the capability after workflow start")
}

func TestProcessFile_UsesVerificationTimestampAtClockBoundary(t *testing.T) {
	req := capabilityRequest()
	registry := pb.NewCapabilityReplayRegistry(4)
	verifiedNow := time.Unix(1_700_000_000, 0).UTC()
	expiresAt := verifiedNow.Add(time.Second)
	token := mintTestCapability([]byte(capabilityKey), pb.ProcessingCapabilityClaims{
		ID:        req.Id,
		Type:      req.Type,
		SourceKey: req.SourceKey,
		DestKey:   req.DestKey,
		UserID:    "u-1",
		SessionID: "session-1",
		ExpiresAt: expiresAt.Unix(),
		Nonce:     "nonce-boundary-1",
	})

	ctx := metadata.NewIncomingContext(context.Background(), metadata.Pairs(
		strings.ToLower(pb.ProcessingCapabilityHeader), token,
	))
	ctx = pb.WithProcessingIdentity(ctx, pb.ProcessingIdentity{UserID: "u-1", SessionID: "session-1"})

	clock := verifiedNow
	server := &Server{
		CapabilitySecret:  []byte(capabilityKey),
		RequireCapability: true,
		ReplayGuard:       registry,
		Now:               func() time.Time { return clock },
		TemporalClient: &mockTemporalClient{executeFunc: func(context.Context, client.StartWorkflowOptions, interface{}, ...interface{}) (client.WorkflowRun, error) {
			// Advance clock past capability expiry while ExecuteWorkflow is in flight.
			clock = expiresAt.Add(time.Second)
			return &mockWorkflowRun{id: "boundary-accepted"}, nil
		}},
	}

	resp, err := server.ProcessFile(ctx, req)
	require.NoError(t, err)
	require.Equal(t, "boundary-accepted", resp.JobId)

	accepted, replayErr := registry.ConsumeAt(
		context.Background(),
		"nonce-boundary-1",
		expiresAt,
		verifiedNow,
	)
	require.NoError(t, replayErr)
	require.False(t, accepted, "nonce must be recorded using verification timestamp even if ExecuteWorkflow crosses ExpiresAt")
}
