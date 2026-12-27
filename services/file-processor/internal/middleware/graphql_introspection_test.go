package middleware

import (
	"bytes"
	"context"
	"errors"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

func TestSelectsIntrospection(t *testing.T) {
	tests := []struct {
		name  string
		query string
		want  bool
	}{
		{name: "schema", query: `{ __schema { types { name } } }`, want: true},
		{name: "type", query: `{ __type(name: "Query") { name } }`, want: true},
		{name: "type without arguments spacing", query: "{__type{name}}", want: true},
		{name: "aliased", query: `{ s: __schema { queryType { name } } }`, want: true},
		{name: "inside a fragment", query: `query { ...F } fragment F on Query { __schema { queryType { name } } }`, want: true},
		{name: "typename is allowed", query: `{ __typename }`, want: false},
		{name: "ordinary query", query: `{ health }`, want: false},
		{name: "a longer name is not the field", query: `{ my__schema __types }`, want: false},
		{name: "string literal", query: `{ health(note: "__schema and __type") }`, want: false},
		{name: "escaped quote keeps the string open", query: `{ health(note: "a \" __schema") }`, want: false},
		{name: "block string", query: "{ health(note: \"\"\"__schema\"\"\") }", want: false},
		{name: "escaped block string terminator", query: "{ health(note: \"\"\" \\\"\"\" __type \"\"\") }", want: false},
		{name: "line comment", query: "{ health # __type\n }", want: false},
		{name: "comment ends at carriage return", query: "{ health # note\r__schema }", want: true},
		{name: "comment separates adjacent names", query: "{health#c\n__schema{types{name}}}", want: true},
		{name: "carriage return comment separates adjacent names", query: "{health#c\r__type(name:\"Query\"){name}}", want: true},
		{name: "crlf comment separates adjacent names", query: "{health#c\r\n__schema{types{name}}}", want: true},
		{name: "quoted string separates adjacent names", query: `{health"x"__schema{types{name}}}`, want: true},
		{name: "block string separates adjacent names", query: `{health"""x"""__schema{types{name}}}`, want: true},
		{name: "comment does not merge split words", query: "{__schem#c\na}", want: false},
		{name: "string does not merge split words", query: `{__schem"x"a}`, want: false},
		{name: "block string does not merge split words", query: `{__ty"""x"""pe}`, want: false},
		{name: "comment at end of query", query: `{health#__schema`, want: false},
		{name: "typename after adjacent comment stays allowed", query: "{health#c\n__typename}", want: false},
		{name: "code after a string", query: `{ health(note: "x") __schema { queryType { name } } }`, want: true},
		{name: "empty", query: ``, want: false},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.want, selectsIntrospection(tc.query))
		})
	}
}

func TestExecutableText(t *testing.T) {
	tests := []struct {
		name  string
		query string
		want  string
	}{
		{
			name:  "comment ending with newline emits one space",
			query: "{health#c\n__schema{types{name}}}",
			want:  "{health __schema{types{name}}}",
		},
		{
			name:  "comment ending with carriage return emits one space",
			query: "{health#c\r__schema}",
			want:  "{health __schema}",
		},
		{
			name:  "quoted string emits one space when it ends",
			query: `{health"x"__schema}`,
			want:  `{health __schema}`,
		},
		{
			name:  "block string emits one space when it ends",
			query: `{health"""x"""__schema}`,
			want:  `{health __schema}`,
		},
		{
			name:  "escaped quotes keep string and block string open",
			query: `{a"\"__schema"b"""\"""__type"""c}`,
			want:  `{a b c}`,
		},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			assert.Equal(t, tc.want, executableText(tc.query))
		})
	}
}

func postGraphQL(t *testing.T, handler http.Handler, body io.Reader) *httptest.ResponseRecorder {
	t.Helper()
	req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/graphql", body)
	recorder := httptest.NewRecorder()
	handler.ServeHTTP(recorder, req)
	return recorder
}

func TestRejectIntrospectionMiddleware(t *testing.T) {
	var forwarded string
	next := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(r.Body)
		require.NoError(t, err)
		forwarded = string(body)
		assert.Equal(t, int64(len(body)), r.ContentLength)
		_, _ = w.Write([]byte(`{"data":{"health":"OK"}}`))
	})
	handler := RejectIntrospectionMiddleware(next)

	t.Run("introspection is rejected before execution", func(t *testing.T) {
		forwarded = ""
		recorder := postGraphQL(t, handler, strings.NewReader(`{"query":"{ __schema { queryType { name } } }"}`))

		assert.Equal(t, http.StatusBadRequest, recorder.Code)
		assert.Equal(t, "application/json", recorder.Header().Get("Content-Type"))
		assert.JSONEq(t, `{"errors":[{"message":"GraphQL introspection is disabled"}]}`, recorder.Body.String())
		assert.Empty(t, forwarded, "the query must not reach the executor")
	})

	t.Run("introspection after adjacent comment is rejected", func(t *testing.T) {
		forwarded = ""
		recorder := postGraphQL(t, handler, strings.NewReader(`{"query":"{health#c\n__schema{types{name}}}"}`))

		assert.Equal(t, http.StatusBadRequest, recorder.Code)
		assert.Equal(t, "application/json", recorder.Header().Get("Content-Type"))
		assert.JSONEq(t, `{"errors":[{"message":"GraphQL introspection is disabled"}]}`, recorder.Body.String())
		assert.Empty(t, forwarded, "the query must not reach the executor")
	})

	t.Run("typename after adjacent comment passes through", func(t *testing.T) {
		const body = `{"query":"{health#c\n__typename}"}`
		forwarded = ""
		recorder := postGraphQL(t, handler, strings.NewReader(body))

		assert.Equal(t, http.StatusOK, recorder.Code)
		assert.Equal(t, body, forwarded)
	})

	t.Run("introspection words inside strings and comments pass through", func(t *testing.T) {
		const body = `{"query":"{ health(note: \"__schema\") # __type\n }"}`
		forwarded = ""
		recorder := postGraphQL(t, handler, strings.NewReader(body))

		assert.Equal(t, http.StatusOK, recorder.Code)
		assert.Equal(t, body, forwarded)
	})

	t.Run("an ordinary query passes with its body intact", func(t *testing.T) {
		const body = `{"query":"{ health }","operationName":null,"variables":{"a":1}}`
		recorder := postGraphQL(t, handler, strings.NewReader(body))

		assert.Equal(t, http.StatusOK, recorder.Code)
		assert.Equal(t, body, forwarded)
	})

	t.Run("a body that is not a query object is left to the executor", func(t *testing.T) {
		const body = `[{"query":"{ __schema { queryType { name } } }"}]`
		recorder := postGraphQL(t, handler, strings.NewReader(body))

		assert.Equal(t, http.StatusOK, recorder.Code)
		assert.Equal(t, body, forwarded)
	})

	t.Run("an unreadable body is a bad request", func(t *testing.T) {
		recorder := postGraphQL(t, handler, iotestErrReader{})

		assert.Equal(t, http.StatusBadRequest, recorder.Code)
		assert.Contains(t, recorder.Body.String(), "invalid request body")
	})

	t.Run("an oversized body is a bad request", func(t *testing.T) {
		oversized := bytes.NewReader(bytes.Repeat([]byte("a"), maxGraphQLBodyBytes+1))
		recorder := postGraphQL(t, handler, oversized)

		assert.Equal(t, http.StatusBadRequest, recorder.Code)
		assert.Contains(t, recorder.Body.String(), "invalid request body")
	})
}

type iotestErrReader struct{}

func (iotestErrReader) Read([]byte) (int, error) { return 0, errors.New("synthetic read failure") }

type failingResponseWriter struct{ header http.Header }

func (w *failingResponseWriter) Header() http.Header { return w.header }

func (*failingResponseWriter) WriteHeader(int) {}

func (*failingResponseWriter) Write([]byte) (int, error) {
	return 0, errors.New("synthetic write failure")
}

func TestRejectIntrospectionMiddlewareLogsAFailedRejectionWrite(t *testing.T) {
	var logs bytes.Buffer
	original := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, nil)))
	t.Cleanup(func() { slog.SetDefault(original) })
	next := http.HandlerFunc(func(http.ResponseWriter, *http.Request) { t.Fatal("must not execute") })
	req := httptest.NewRequestWithContext(context.Background(), http.MethodPost, "/graphql",
		strings.NewReader(`{"query":"{ __schema { queryType { name } } }"}`))

	RejectIntrospectionMiddleware(next).ServeHTTP(&failingResponseWriter{header: http.Header{}}, req)

	assert.Contains(t, logs.String(), "failed to write the GraphQL introspection rejection")
	assert.Contains(t, logs.String(), "error_type")
}
