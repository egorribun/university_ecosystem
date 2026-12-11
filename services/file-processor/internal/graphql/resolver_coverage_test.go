package graphql

// Coverage tests (testing session 9) for the GraphQL resolver: ProcessFile
// happy/error paths, sanitizeKey traversal guards and the sub-resolver
// accessors. Mirrors the manual fakeTemporalClient idiom from
// internal/service/server_test.go (it is unexported there, so duplicated).

import (
	"context"
	"strings"
	"testing"

	gql "github.com/graph-gophers/graphql-go"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/file-processor/internal/workflow"
	"go.temporal.io/sdk/client"
)

type fakeWorkflowRun struct {
	client.WorkflowRun
	id string
}

func (f *fakeWorkflowRun) GetID() string { return f.id }

type fakeTemporalClient struct {
	client.Client
	executeFunc func(ctx context.Context, options client.StartWorkflowOptions, wf interface{}, args ...interface{}) (client.WorkflowRun, error)
}

func (f *fakeTemporalClient) ExecuteWorkflow(ctx context.Context, options client.StartWorkflowOptions, wf interface{}, args ...interface{}) (client.WorkflowRun, error) {
	if f.executeFunc != nil {
		return f.executeFunc(ctx, options, wf, args...)
	}
	return &fakeWorkflowRun{id: "noop"}, nil
}

func int32Ptr(v int32) *int32 { return &v }

// ---------------------------------------------------------------------------
// sanitizeKey
// ---------------------------------------------------------------------------

func TestSanitizeKey(t *testing.T) {
	cases := []struct {
		name    string
		input   string
		want    string
		wantErr bool
	}{
		{"clean path", "uploads/file.png", "uploads/file.png", false},
		{"leading slash collapsed", "/uploads/a.png", "uploads/a.png", false},
		{"traversal rejected", "../etc/passwd", "", true},
		{"embedded traversal rejected", "uploads/../../etc/passwd", "", true},
		{"backslash traversal rejected", `uploads\\..\\etc\\passwd`, "", true},
		{"backslash absolute rejected", `C:\\Windows\\system32`, "", true},
		{"empty rejected", "", "", true},
		{"root rejected", "/", "", true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := sanitizeKey(tc.input)
			if tc.wantErr {
				require.Error(t, err)
				return
			}
			require.NoError(t, err)
			assert.Equal(t, tc.want, got)
		})
	}
}

// ---------------------------------------------------------------------------
// Resolver.File
// ---------------------------------------------------------------------------

func TestFile_ResolvesSanitizedURL(t *testing.T) {
	r := &Resolver{}
	fr := r.File(struct{ ID gql.ID }{ID: gql.ID("uploads/photo.png")})
	require.NotNil(t, fr)
	assert.Equal(t, gql.ID("uploads/photo.png"), fr.ID())
	assert.Equal(t, "/api/v1/img/uploads/photo.png", fr.URL())
	assert.NotNil(t, fr.Size())
	assert.NotNil(t, fr.Type())
}

func TestFile_TraversalFallsBackToInvalidPath(t *testing.T) {
	r := &Resolver{}
	fr := r.File(struct{ ID gql.ID }{ID: gql.ID("../../etc/passwd")})
	require.NotNil(t, fr)
	assert.Equal(t, gql.ID("invalid-path"), fr.ID())
}

func TestHealth_ReturnsOK(t *testing.T) {
	r := &Resolver{}
	assert.Equal(t, "OK", r.Health())
}

// ---------------------------------------------------------------------------
// Resolver.ProcessFile
// ---------------------------------------------------------------------------

func TestProcessFile_SuccessThreadsOptionsAndPrefix(t *testing.T) {
	var capturedOptions client.StartWorkflowOptions
	var capturedJob workflow.ProcessJob
	fake := &fakeTemporalClient{
		executeFunc: func(_ context.Context, options client.StartWorkflowOptions, _ interface{}, args ...interface{}) (client.WorkflowRun, error) {
			capturedOptions = options
			require.Len(t, args, 1)
			capturedJob = args[0].(workflow.ProcessJob)
			return &fakeWorkflowRun{id: "wf-run-1"}, nil
		},
	}
	r := &Resolver{TemporalClient: fake}

	input := ProcessFileInput{
		Type:      "image_resize",
		SourceKey: "src/a.png",
		DestKey:   "dst/a.png",
		Width:     int32Ptr(640),
		Height:    int32Ptr(480),
	}
	jobRes, err := r.ProcessFile(context.Background(), struct{ Input ProcessFileInput }{Input: input})
	require.NoError(t, err)
	require.NotNil(t, jobRes)

	assert.Equal(t, gql.ID("wf-run-1"), jobRes.JobID())
	assert.Equal(t, "STARTED", jobRes.Status())
	assert.Nil(t, jobRes.ResultURL())
	assert.True(t, strings.HasPrefix(capturedOptions.ID, "file-process-"))
	assert.False(t, strings.HasPrefix(capturedOptions.ID, "file-process-file-process-"))
	assert.Equal(t, "FILE_PROCESSING_TASK_QUEUE", capturedOptions.TaskQueue)
	assert.Equal(t, 640, capturedJob.Options["width"])
	assert.Equal(t, 480, capturedJob.Options["height"])
	assert.Equal(t, "src/a.png", capturedJob.SourceKey)
	assert.Equal(t, "dst/a.png", capturedJob.DestKey)
}

func TestProcessFilePreservesOptionalResizeDimensions(t *testing.T) {
	for _, test := range []struct {
		name          string
		width, height *int32
		want          map[string]interface{}
	}{
		{name: "omitted", want: map[string]interface{}{}},
		{name: "width only", width: int32Ptr(640), want: map[string]interface{}{"width": 640}},
		{name: "height only", height: int32Ptr(480), want: map[string]interface{}{"height": 480}},
		{name: "explicit zero", width: int32Ptr(0), height: int32Ptr(0), want: map[string]interface{}{"width": 0, "height": 0}},
	} {
		t.Run(test.name, func(t *testing.T) {
			var job workflow.ProcessJob
			resolver := &Resolver{TemporalClient: &fakeTemporalClient{
				executeFunc: func(_ context.Context, _ client.StartWorkflowOptions, _ interface{}, args ...interface{}) (client.WorkflowRun, error) {
					job = args[0].(workflow.ProcessJob)
					return &fakeWorkflowRun{id: "resize-options"}, nil
				},
			}}
			_, err := resolver.ProcessFile(context.Background(), struct{ Input ProcessFileInput }{
				Input: ProcessFileInput{Type: "image_resize", SourceKey: "src/a.png", DestKey: "dst/a.png", Width: test.width, Height: test.height},
			})
			require.NoError(t, err)
			require.Equal(t, test.want, job.Options)
		})
	}
}

func TestProcessFile_InvalidSourceKeyRejected(t *testing.T) {
	r := &Resolver{TemporalClient: &fakeTemporalClient{}}
	_, err := r.ProcessFile(context.Background(), struct{ Input ProcessFileInput }{
		Input: ProcessFileInput{Type: "image_resize", SourceKey: "../etc/passwd", DestKey: "dst/ok.png"},
	})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "invalid source key")
}

func TestProcessFile_InvalidDestKeyRejected(t *testing.T) {
	r := &Resolver{TemporalClient: &fakeTemporalClient{}}
	_, err := r.ProcessFile(context.Background(), struct{ Input ProcessFileInput }{
		Input: ProcessFileInput{Type: "image_resize", SourceKey: "src/ok.png", DestKey: "../../boom"},
	})
	require.Error(t, err)
	assert.Contains(t, err.Error(), "invalid destination key")
}

func TestProcessFile_ExecuteWorkflowErrorPropagates(t *testing.T) {
	fake := &fakeTemporalClient{
		executeFunc: func(_ context.Context, _ client.StartWorkflowOptions, _ interface{}, _ ...interface{}) (client.WorkflowRun, error) {
			return nil, assert.AnError
		},
	}
	r := &Resolver{TemporalClient: fake}
	_, err := r.ProcessFile(context.Background(), struct{ Input ProcessFileInput }{
		Input: ProcessFileInput{Type: "image_resize", SourceKey: "src/ok.png", DestKey: "dst/ok.png"},
	})
	require.Error(t, err)
}

func TestProcessFile_NilTemporalClientReturnsError(t *testing.T) {
	var nilResolver *Resolver
	_, err := nilResolver.ProcessFile(context.Background(), struct{ Input ProcessFileInput }{
		Input: ProcessFileInput{Type: "image_resize", SourceKey: "src/ok.png", DestKey: "dst/ok.png"},
	})
	require.ErrorContains(t, err, "resolver is nil")

	r := &Resolver{TemporalClient: nil}
	_, err = r.ProcessFile(context.Background(), struct{ Input ProcessFileInput }{
		Input: ProcessFileInput{Type: "image_resize", SourceKey: "src/ok.png", DestKey: "dst/ok.png"},
	})
	require.ErrorContains(t, err, "temporal client unavailable")
}

func TestFile_URLIsThePortablePublicImagePath(t *testing.T) {
	r := &Resolver{}
	fr := r.File(struct{ ID gql.ID }{ID: gql.ID("/news_images/a b?.png")})
	require.NotNil(t, fr)
	// A same-origin path through the backend image proxy works in every
	// environment and keeps its public-prefix authorization in front of storage.
	assert.Equal(t, "/api/v1/img/news_images/a%20b%3F.png", fr.URL())
}
