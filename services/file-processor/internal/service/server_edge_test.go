package service

// Coverage tests (testing session 10) for validateProcessFileRequest arms that
// TestGRPCPathTraversalRejection (path-traversal + oversized-key) does not
// reach: empty/overlong id, unsupported type, empty source/dest, options-count
// limit, and oversized option key/value. Direct gRPC-handler calls with a nil
// TemporalClient — every case returns at the validation boundary before any
// workflow start, so no Temporal connection is needed.

import (
	"context"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	pb "github.com/university-ecosystem/core/gen/go/file_processor/v1"
	"github.com/university-ecosystem/file-processor/internal/jobcontract"
	"google.golang.org/grpc/codes"
	"google.golang.org/grpc/status"
)

func TestValidateProcessFileRequest_RejectionArms(t *testing.T) {
	s := &Server{TemporalClient: nil}
	ctx := context.Background()

	bigOptions := make(map[string]string, maxOptionsCount+1)
	for i := 0; i < maxOptionsCount+1; i++ {
		bigOptions[string(rune('a'+i))] = "1"
	}

	cases := []struct {
		name         string
		req          *pb.ProcessFileRequest
		wantContains string
	}{
		{
			name:         "nil request",
			req:          nil,
			wantContains: "request is required",
		},
		{
			name:         "empty id",
			req:          &pb.ProcessFileRequest{Type: "image_resize", SourceKey: "s", DestKey: "d"},
			wantContains: "id is required",
		},
		{
			name:         "whitespace id",
			req:          &pb.ProcessFileRequest{Id: "   ", Type: "image_resize", SourceKey: "s", DestKey: "d"},
			wantContains: "id is required",
		},
		{
			name:         "control char id",
			req:          &pb.ProcessFileRequest{Id: "job\x00bad", Type: "image_resize", SourceKey: "s", DestKey: "d"},
			wantContains: "id contains invalid characters",
		},
		{
			name: "id over shared limit",
			req: &pb.ProcessFileRequest{
				Id: strings.Repeat("j", jobcontract.MaxIDLen+1), Type: "image_resize", SourceKey: "s", DestKey: "d",
			},
			wantContains: "id exceeds",
		},
		{
			name:         "unsupported type",
			req:          &pb.ProcessFileRequest{Id: "x", Type: "audio_normalize", SourceKey: "s", DestKey: "d"},
			wantContains: "unsupported file type",
		},
		{
			name:         "empty source key",
			req:          &pb.ProcessFileRequest{Id: "x", Type: "image_resize", SourceKey: "", DestKey: "d"},
			wantContains: "source_key and dest_key are required",
		},
		{
			name:         "empty dest key",
			req:          &pb.ProcessFileRequest{Id: "x", Type: "image_resize", SourceKey: "s", DestKey: ""},
			wantContains: "source_key and dest_key are required",
		},
		{
			name: "options count over limit",
			req: &pb.ProcessFileRequest{
				Id: "x", Type: "image_resize", SourceKey: "s", DestKey: "d", Options: bigOptions,
			},
			wantContains: "options count",
		},
		{
			name: "empty option key",
			req: &pb.ProcessFileRequest{
				Id: "x", Type: "image_resize", SourceKey: "s", DestKey: "d",
				Options: map[string]string{"": "v"},
			},
			wantContains: "option key must not be empty",
		},
		{
			name: "option key too long",
			req: &pb.ProcessFileRequest{
				Id: "x", Type: "image_resize", SourceKey: "s", DestKey: "d",
				Options: map[string]string{strings.Repeat("k", maxOptionKeyLen+1): "v"},
			},
			wantContains: "exceeds size limit",
		},
		{
			name: "option value too long",
			req: &pb.ProcessFileRequest{
				Id: "x", Type: "image_resize", SourceKey: "s", DestKey: "d",
				Options: map[string]string{"width": strings.Repeat("v", maxOptionValueLen+1)},
			},
			wantContains: "exceeds size limit",
		},
		{
			name: "absolute source key",
			req: &pb.ProcessFileRequest{
				Id: "x", Type: "image_resize", SourceKey: "/etc/passwd", DestKey: "d",
			},
			wantContains: "absolute path",
		},
		{
			name: "absolute destination key",
			req: &pb.ProcessFileRequest{
				Id: "x", Type: "image_resize", SourceKey: "s", DestKey: `\\etc\\passwd`,
			},
			wantContains: "absolute path",
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			_, err := s.ProcessFile(ctx, tc.req)
			require.Error(t, err)
			st, ok := status.FromError(err)
			require.True(t, ok, "expected a gRPC status error")
			assert.Equal(t, codes.InvalidArgument, st.Code())
			assert.Contains(t, st.Message(), tc.wantContains)
		})
	}
}

func TestValidateProcessFileRequestEnforcesSharedJobIDLimit(t *testing.T) {
	for _, test := range []struct {
		name    string
		id      string
		wantErr bool
	}{
		{name: "limit accepted", id: strings.Repeat("j", jobcontract.MaxIDLen)},
		{name: "over limit rejected", id: strings.Repeat("j", jobcontract.MaxIDLen+1), wantErr: true},
	} {
		t.Run(test.name, func(t *testing.T) {
			req := &pb.ProcessFileRequest{
				Id:        test.id,
				Type:      "image_resize",
				SourceKey: "input/image.png",
				DestKey:   "output/image.png",
			}

			err := validateProcessFileRequest(req)
			if !test.wantErr {
				require.NoError(t, err)
				return
			}

			require.Error(t, err, "gRPC must enforce the same bounded job ID contract as asynchronous ingress")
			assert.Equal(t, codes.InvalidArgument, status.Code(err))
			assert.Contains(t, status.Convert(err).Message(), "id")
		})
	}
}

func TestProcessFile_NilServerReturnsUnavailable(t *testing.T) {
	var nilServer *Server
	req := &pb.ProcessFileRequest{
		Id:        "job-nil-server",
		Type:      "image_resize",
		SourceKey: "input/image.png",
		DestKey:   "output/image.png",
	}
	_, err := nilServer.ProcessFile(context.Background(), req)
	require.Error(t, err)
	assert.Equal(t, codes.Unavailable, status.Code(err))
	assert.Contains(t, status.Convert(err).Message(), "temporal client unavailable")
}

func TestProcessFile_NilTemporalClientReturnsUnavailable(t *testing.T) {
	s := &Server{TemporalClient: nil}
	req := &pb.ProcessFileRequest{
		Id:        "job-nil-temporal",
		Type:      "image_resize",
		SourceKey: "input/image.png",
		DestKey:   "output/image.png",
	}
	_, err := s.ProcessFile(context.Background(), req)
	require.Error(t, err)
	assert.Equal(t, codes.Unavailable, status.Code(err))
	assert.Contains(t, status.Convert(err).Message(), "temporal client unavailable")
}
