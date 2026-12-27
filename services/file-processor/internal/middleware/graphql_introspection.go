package middleware

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/http"
	"regexp"
	"strings"
)

var introspectionFieldPattern = regexp.MustCompile(`\b__(?:schema|type)\b`)

// RejectIntrospectionMiddleware answers a query that selects __schema or __type
// with a GraphQL error instead of executing it. The schema's own introspection
// restriction already withholds the data, but it does so silently with an empty
// result; an explicit rejection tells a client the feature is off and lets
// monitoring distinguish a probe from a normal query. __typename stays allowed.
//
// It must run behind MaxQueryDepthMiddleware, which has already bounded and
// validated the body; a body that does not parse here is passed on so the
// downstream handler reports it in its usual way.
func RejectIntrospectionMiddleware(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, err := io.ReadAll(io.LimitReader(r.Body, maxGraphQLBodyBytes+1))
		if err != nil || len(body) > maxGraphQLBodyBytes {
			http.Error(w, `{"errors":[{"message":"invalid request body"}]}`, http.StatusBadRequest)
			return
		}
		r.Body = io.NopCloser(bytes.NewReader(body))
		r.ContentLength = int64(len(body))

		var req graphqlRequest
		if json.Unmarshal(body, &req) == nil && selectsIntrospection(req.Query) {
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusBadRequest)
			if _, writeErr := w.Write([]byte(`{"errors":[{"message":"GraphQL introspection is disabled"}]}`)); writeErr != nil {
				slog.Default().WarnContext(r.Context(), "failed to write the GraphQL introspection rejection",
					"error_type", fmt.Sprintf("%T", writeErr))
			}
			return
		}
		next.ServeHTTP(w, r)
	})
}

// selectsIntrospection reports whether the executable text of a query names
// __schema or __type. String values and comments are ignored, so a query that
// only mentions the words in a literal is not rejected.
func selectsIntrospection(query string) bool {
	return introspectionFieldPattern.MatchString(executableText(query))
}

// executableText replaces string literals, block strings and # comments with a
// single space so the remaining text holds only names and punctuation without
// fusing adjacent tokens.
func executableText(query string) string {
	var code strings.Builder
	code.Grow(len(query))
	inString, inBlockString, inComment, escaped := false, false, false, false
	for i := 0; i < len(query); {
		switch {
		case escaped:
			escaped = false
			i++
		case inComment:
			inComment = query[i] != '\n' && query[i] != '\r'
			if !inComment {
				code.WriteByte(' ')
			}
			i++
		case inBlockString:
			var next int
			next, inBlockString = advanceBlockString(query, i)
			if !inBlockString {
				code.WriteByte(' ')
			}
			i = next
		case inString:
			escaped, inString = advanceQuotedString(query[i])
			if !inString {
				code.WriteByte(' ')
			}
			i++
		case query[i] == '#':
			inComment = true
			i++
		case stringsHasPrefixAt(query, i, `"""`):
			inBlockString = true
			i += 3
		case query[i] == '"':
			inString = true
			i++
		default:
			code.WriteByte(query[i])
			i++
		}
	}
	return code.String()
}
