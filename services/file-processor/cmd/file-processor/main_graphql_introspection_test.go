package main

import (
	"context"
	"crypto/rand"
	"crypto/rsa"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/golang-jwt/jwt/v5"
	"github.com/graph-gophers/graphql-go"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
	"github.com/university-ecosystem/file-processor/internal/config"
)

var introspectionQueries = map[string]string{
	"__schema": `{ __schema { queryType { name } } }`,
	"__type":   `{ __type(name: "Query") { name } }`,
}

// graphQLServerFor runs the production bootstrap for an environment and returns
// its HTTP handler, a valid bearer token for it, and the schema it built.
func graphQLServerFor(t *testing.T, environment string) (http.Handler, string, *graphql.Schema) {
	t.Helper()
	useRepositoryGraphQLSchema(t)
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)

	oldParse := parseGraphQLSchemaFunc
	t.Cleanup(func() { parseGraphQLSchemaFunc = oldParse })
	var schema *graphql.Schema
	parseGraphQLSchemaFunc = func(source string, resolver interface{}, opts ...graphql.SchemaOpt) (*graphql.Schema, error) {
		parsed, parseErr := oldParse(source, resolver, opts...)
		schema = parsed
		return parsed, parseErr
	}
	srv, err := setupGraphQLServer(
		context.Background(),
		&config.Config{
			GraphQLPort: "0",
			Environment: environment,
			JWTAudience: defaultJWTAudience,
			JWTIssuer:   "university-ecosystem",
		},
		&key.PublicKey,
		nil,
		discardLogger(),
		jwtAuthOptions{Audience: defaultJWTAudience, Issuer: "university-ecosystem", RequireRS256: true},
	)
	require.NoError(t, err)
	require.NotNil(t, schema)

	claims := validAuthClaims("user-123", "11111111-1111-4111-8111-111111111111")
	claims["iss"] = "university-ecosystem"
	signed, err := jwt.NewWithClaims(jwt.SigningMethodRS256, claims).SignedString(key)
	require.NoError(t, err)
	return srv.Handler, signed, schema
}

func postGraphQLQuery(t *testing.T, handler http.Handler, token, query string) *httptest.ResponseRecorder {
	t.Helper()
	body := `{"query":` + jsonString(query) + `}`
	req := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/graphql", strings.NewReader(body))
	req.Header.Set("Authorization", "Bearer "+token)
	req.Header.Set("Content-Type", "application/json")
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, req)
	return recorder
}

func jsonString(value string) string {
	return `"` + strings.ReplaceAll(value, `"`, `\"`) + `"`
}

func TestGraphQLIntrospectionAnsweredInDevelopment(t *testing.T) {
	handler, token, _ := graphQLServerFor(t, "development")

	for name, query := range introspectionQueries {
		t.Run(name, func(t *testing.T) {
			recorder := postGraphQLQuery(t, handler, token, query)

			require.Equal(t, http.StatusOK, recorder.Code)
			assert.Contains(t, recorder.Body.String(), `"name":"Query"`)
		})
	}
}

func TestGraphQLIntrospectionRejectedOutsideDevelopment(t *testing.T) {
	for _, environment := range []string{"production", " Production ", "staging", "test", "testing"} {
		t.Run(environment, func(t *testing.T) {
			handler, token, schema := graphQLServerFor(t, environment)

			for name, query := range introspectionQueries {
				recorder := postGraphQLQuery(t, handler, token, query)
				assert.Equal(t, http.StatusBadRequest, recorder.Code, name)
				assert.JSONEq(t, `{"errors":[{"message":"GraphQL introspection is disabled"}]}`, recorder.Body.String(), name)

				// The schema itself also withholds introspection, so a path that
				// bypasses the HTTP gate still leaks nothing.
				response := schema.Exec(context.Background(), query, "", nil)
				assert.JSONEq(t, `{}`, string(response.Data), name)
			}

			health := postGraphQLQuery(t, handler, token, "{ health }")
			assert.Equal(t, http.StatusOK, health.Code)
			assert.JSONEq(t, `{"data":{"health":"OK"}}`, health.Body.String())
		})
	}
}
