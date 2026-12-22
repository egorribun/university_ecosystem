package middleware

import (
	"io"
	"regexp"
	"strings"

	"github.com/getsentry/sentry-go"
	"github.com/gin-gonic/gin"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"

	"github.com/university-ecosystem/services/pkg/logging"
)

// The search boxes put the typed text in the query string.
// addressSearchParameter finds it in a request line or a Referer header.
var addressSearchParameter = regexp.MustCompile(
	`(?i)([?&](?:` + strings.Join(logging.SearchTextParameters(), "|") + `)=)[^&#\s"]*`,
)

const hiddenSearchParameter = "${1}[REDACTED]"

// hideAddressText hides the words in plain addresses and in ones encoded into
// another address.
func hideAddressText(value string) string {
	return logging.HideEncodedSearchText(addressSearchParameter.ReplaceAllString(value, hiddenSearchParameter))
}

// SearchTextSpan hides the search text in the query otelgin puts on the server
// span. Register it after otelgin: the later value of an attribute wins.
func SearchTextSpan() gin.HandlerFunc {
	return func(c *gin.Context) {
		raw := c.Request.URL.RawQuery
		if safe := logging.RedactQuery(raw); safe != raw {
			trace.SpanFromContext(c.Request.Context()).SetAttributes(attribute.String("url.query", safe))
		}
		c.Next()
	}
}

// ScrubSentryEvent hides the search text in the request an event describes.
func ScrubSentryEvent(event *sentry.Event, _ *sentry.EventHint) *sentry.Event {
	if request := event.Request; request != nil {
		request.QueryString = logging.RedactQuery(request.QueryString)
		for name, value := range request.Headers {
			if strings.EqualFold(name, "Referer") {
				request.Headers[name] = hideAddressText(value)
			}
		}
	}
	return event
}

type searchTextFreeWriter struct{ target io.Writer }

// SearchTextFreeWriter wraps the writer of gin.Recovery, which dumps the whole
// request, address and Referer included, when a client goes away mid-response.
func SearchTextFreeWriter(target io.Writer) io.Writer {
	return searchTextFreeWriter{target: target}
}

func (w searchTextFreeWriter) Write(data []byte) (int, error) {
	if _, err := w.target.Write([]byte(hideAddressText(string(data)))); err != nil {
		return 0, err
	}
	return len(data), nil
}
