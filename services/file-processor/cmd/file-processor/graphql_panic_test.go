package main

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"fmt"
	"log"
	"log/slog"
	"net/http"
	"sync"
	"testing"

	"github.com/golang-jwt/jwt/v5"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/file-processor/internal/config"
	"go.temporal.io/sdk/client"
)

// panickingTemporal fails a workflow start with a panic whose words hold what
// the caller sent.
type panickingTemporal struct{ client.Client }

func (panickingTemporal) ExecuteWorkflow(
	_ context.Context, _ client.StartWorkflowOptions, _ interface{}, args ...interface{},
) (client.WorkflowRun, error) {
	panic(fmt.Sprintf("start %v", args))
}

type lockedBuffer struct {
	mu     sync.Mutex
	buffer bytes.Buffer
}

func (b *lockedBuffer) Write(data []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.Write(data)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buffer.String()
}

// graphql-go recovers a resolver's panic itself, so the log of it is the
// service's to keep free of the request.
func TestGraphQLResolverPanicLogsNothingOfTheRequest(t *testing.T) {
	const user, source = "3f8b2c1a-9d47-4e06-a5b3-7c1e0f2d8a64", "uploads/zz-source-picture.png"
	useRepositoryGraphQLSchema(t)
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)

	output := &lockedBuffer{}
	logger := slog.New(slog.NewJSONHandler(output, nil))
	previousLogger, previousOutput, previousFlags := slog.Default(), log.Writer(), log.Flags()
	slog.SetDefault(logger)
	log.SetOutput(output)
	t.Cleanup(func() {
		slog.SetDefault(previousLogger)
		log.SetOutput(previousOutput)
		log.SetFlags(previousFlags)
	})

	server, err := setupGraphQLServer(
		t.Context(),
		&config.Config{GraphQLPort: "0", Environment: "production", JWTAudience: defaultJWTAudience, JWTIssuer: "university-ecosystem"},
		&key.PublicKey,
		panickingTemporal{},
		logger,
		jwtAuthOptions{Audience: defaultJWTAudience, Issuer: "university-ecosystem", RequireRS256: true},
	)
	require.NoError(t, err)
	claims := validAuthClaims(user, "11111111-1111-4111-8111-111111111111")
	claims["iss"] = "university-ecosystem"
	token, err := jwt.NewWithClaims(jwt.SigningMethodRS256, claims).SignedString(key)
	require.NoError(t, err)

	answer := postGraphQLQuery(t, server.Handler, token, fmt.Sprintf(
		`mutation { processFile(input: {type: "image_resize", sourceKey: "%s", destKey: "uploads/out.png", capability: ""}) { jobId } }`,
		source))

	require.Equal(t, http.StatusOK, answer.Code)
	require.Contains(t, answer.Body.String(), "panic occurred", "the resolver panicked")
	logged := output.String()
	assert.Contains(t, logged, `"msg":"Panic recovered"`)
	assert.Contains(t, logged, `"panic":"string"`)
	assert.Contains(t, logged, "panickingTemporal.ExecuteWorkflow", "the stack names the failing code")
	for _, private := range []string{user, source, token} {
		assert.NotContains(t, logged, private)
	}
}
