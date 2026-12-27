package middleware

import (
	"errors"
	"net/http"
	"regexp"
	"strings"
	"syscall"

	"github.com/getsentry/sentry-go"
	sentrygin "github.com/getsentry/sentry-go/gin"
	"github.com/gin-gonic/gin"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/trace"

	"github.com/university-ecosystem/services/pkg/logging"
)

// The search boxes put the typed text in the query string.
// addressSearchParameter finds it in an address, as a Referer header carries one.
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

// SentryRoute names the route on the events of a request: a panic with a string
// has no exception value that would say where it happened. Register it after
// sentrygin.
func SentryRoute() gin.HandlerFunc {
	return func(c *gin.Context) {
		if hub := sentrygin.GetHubFromContext(c); hub != nil {
			hub.Scope().SetTag("route", c.FullPath())
		}
		c.Next()
	}
}

// clientWentAway reports whether a panic only says that the connection broke off.
// The reverse proxy raises http.ErrAbortHandler for that, over HTTP/3 too.
func clientWentAway(recovered any) bool {
	if recovered == http.ErrAbortHandler {
		return true
	}
	err, ok := recovered.(error)
	return ok && (errors.Is(err, syscall.EPIPE) || errors.Is(err, syscall.ECONNRESET))
}

// The request headers an error event keeps. Every other one can hold a
// credential: the cookies, the CSRF value, and what the gateway forwards or adds
// itself, the processing capability and the identity signature.
var sentryRequestHeaders = map[string]bool{
	"Accept": true, "Content-Length": true, "Content-Type": true, "Host": true,
	"Origin": true, "Referer": true, "User-Agent": true, "X-Request-Id": true,
}

// ScrubSentryEvent keeps out of an event what only the request knows: the search
// text, anything that could be a credential and the words of a recovered panic.
// It drops the event of a client that went away: that is no fault to track.
func ScrubSentryEvent(event *sentry.Event, hint *sentry.EventHint) *sentry.Event {
	if event == nil || (hint != nil && clientWentAway(hint.RecoveredException)) {
		return nil
	}
	if request := event.Request; request != nil {
		request.QueryString = logging.RedactQuery(request.QueryString)
		request.Cookies, request.Data = "", ""
		for name, value := range request.Headers {
			switch canonical := http.CanonicalHeaderKey(name); {
			case !sentryRequestHeaders[canonical]:
				delete(request.Headers, name)
			case canonical == "Referer":
				request.Headers[name] = hideReferer(value)
			}
		}
	}
	if hint != nil && hint.RecoveredException != nil {
		hidePanicText(event, logging.PanicSummary(hint.RecoveredException))
	}
	return event
}

// hideReferer hides in the address a request came from what is hidden in its
// own query: browsers send a page's query along, a token in it included.
func hideReferer(address string) string {
	address, _, _ = strings.Cut(address, "#")
	address = hideAddressText(address)
	page, query, hasQuery := strings.Cut(address, "?")
	page = stripUserinfo(page)
	if !hasQuery {
		return page
	}
	return page + "?" + logging.RedactQuery(query)
}

// stripUserinfo removes credentials before "@" in a URL authority without
// re-encoding the rest of the address.
func stripUserinfo(page string) string {
	scheme, rest, hasScheme := strings.Cut(page, "://")
	if !hasScheme {
		return page
	}
	authority, path := rest, ""
	if slash := strings.IndexByte(rest, '/'); slash >= 0 {
		authority, path = rest[:slash], rest[slash:]
	}
	if at := strings.LastIndexByte(authority, '@'); at >= 0 {
		return scheme + "://" + authority[at+1:] + path
	}
	return page
}

// hidePanicText replaces what a panic said wherever Sentry put it: in the
// message of a panic with a string, in the value of one with an error.
func hidePanicText(event *sentry.Event, summary string) {
	if event.Message != "" {
		event.Message = summary
	}
	for index := range event.Exception {
		event.Exception[index].Value = summary
	}
}
