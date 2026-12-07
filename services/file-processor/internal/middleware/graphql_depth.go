// Package middleware provides HTTP middleware for the file-processor GraphQL API.
package middleware

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"time"
)

// graphqlRequest represents a parsed GraphQL HTTP request body.
type graphqlRequest struct {
	Query string `json:"query"`
}

const maxGraphQLBodyBytes = 1 << 20

// MaxQueryDepthMiddleware rejects GraphQL queries exceeding the given depth.
// RZ-24-05: Parity with Python backend's QueryDepthLimiter defense layer.
func MaxQueryDepthMiddleware(maxDepth int, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// The relay handler decodes JSON and executes GraphQL for every method, so
		// reject non-POST requests here before it can read or execute their bodies.
		if r.Body != nil {
			requestBody := r.Body
			defer func(ctx context.Context) {
				if err := requestBody.Close(); err != nil {
					slog.Default().WarnContext(
						ctx,
						"failed to close GraphQL request body",
						"error_type", fmt.Sprintf("%T", err),
					)
				}
			}(r.Context())
		}
		if r.Method != http.MethodPost {
			w.Header().Set("Allow", http.MethodPost)
			http.Error(w, "method not allowed", http.StatusMethodNotAllowed)
			return
		}
		if r.Body == nil {
			http.Error(w, `{"errors":[{"message":"invalid request body"}]}`, http.StatusBadRequest)
			return
		}

		// RZ-33-22: Read at most one byte beyond the 1MB limit. Reading only the
		// limit silently truncated oversized JSON and accepted a shorter request.
		bodyBytes, err := io.ReadAll(io.LimitReader(r.Body, maxGraphQLBodyBytes+1))
		if err != nil {
			http.Error(w, `{"errors":[{"message":"invalid request body"}]}`, http.StatusBadRequest)
			return
		}
		if len(bodyBytes) > maxGraphQLBodyBytes {
			http.Error(w, `{"errors":[{"message":"request body exceeds 1 MiB limit"}]}`, http.StatusRequestEntityTooLarge)
			return
		}

		var req graphqlRequest
		if err := json.Unmarshal(bodyBytes, &req); err != nil {
			http.Error(w, `{"errors":[{"message":"invalid request body"}]}`, http.StatusBadRequest)
			return
		}

		depth := estimateQueryDepth(req.Query)
		if depth > maxDepth {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			response := struct {
				Errors []struct {
					Message string `json:"message"`
				} `json:"errors"`
			}{Errors: []struct {
				Message string `json:"message"`
			}{{Message: fmt.Sprintf("query depth %d exceeds maximum allowed depth of %d", depth, maxDepth)}}}
			_ = json.NewEncoder(w).Encode(response) //nolint:errcheck
			return
		}

		// Restore the original body for the downstream handler — preserves
		// variables, operationName, and extensions that were in the request.
		r.Body = io.NopCloser(bytes.NewReader(bodyBytes))
		r.ContentLength = int64(len(bodyBytes))

		next.ServeHTTP(w, r)
	})
}

// estimateQueryDepth estimates the nesting depth of a GraphQL query
// by counting brace nesting levels. This is a lightweight heuristic
// that avoids the overhead of full AST parsing.
func estimateQueryDepth(query string) int {
	maxDepth := 0
	currentDepth := 0
	inString := false
	inBlockString := false
	escaped := false   // RZ-26-05: track backslash escapes inside strings
	inComment := false // PERF-27-01: skip GraphQL # line comments

	for i := 0; i < len(query); {
		if escaped {
			escaped = false
			i++
			continue
		}
		if inComment {
			if query[i] == '\n' || query[i] == '\r' {
				inComment = false
			}
			i++
			continue
		}
		if inBlockString {
			var next int
			next, inBlockString = advanceBlockString(query, i)
			i = next
			continue
		}
		if inString {
			escaped, inString = advanceQuotedString(query[i])
			i++
			continue
		}
		if query[i] == '#' {
			inComment = true
			i++
			continue
		}
		if stringsHasPrefixAt(query, i, `"""`) {
			inBlockString = true
			i += 3
			continue
		}
		switch query[i] {
		case '"':
			inString = true
		case '{':
			currentDepth++
			if currentDepth > maxDepth {
				maxDepth = currentDepth
			}
		case '}':
			if currentDepth > 0 {
				currentDepth--
			}
		}
		i++
	}
	return maxDepth
}

func stringsHasPrefixAt(s string, idx int, prefix string) bool {
	return idx+len(prefix) <= len(s) && s[idx:idx+len(prefix)] == prefix
}

func advanceBlockString(query string, i int) (int, bool) {
	if stringsHasPrefixAt(query, i, `\"""`) {
		return i + 4, true
	}
	if stringsHasPrefixAt(query, i, `"""`) {
		return i + 3, false
	}
	return i + 1, true
}

func advanceQuotedString(ch byte) (escaped bool, inString bool) {
	if ch == '\\' {
		return true, true
	}
	return false, ch != '"'
}

// RequestTimeoutMiddleware applies a hard deadline to GraphQL requests.
// RZ-24-05: Prevents long-running queries from consuming server resources.
func RequestTimeoutMiddleware(timeout time.Duration, next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), timeout)
		defer cancel()
		next.ServeHTTP(w, r.WithContext(ctx))
	})
}
