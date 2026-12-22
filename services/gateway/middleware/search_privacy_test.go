package middleware

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/getsentry/sentry-go"
	sentrygin "github.com/getsentry/sentry-go/gin"
	"github.com/gin-gonic/gin"
	"go.opentelemetry.io/contrib/instrumentation/github.com/gin-gonic/gin/otelgin"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
)

const (
	typedText     = "zzanna"
	searchTarget  = "/api/v1/search?q=" + typedText + "+petrov%26" + typedText + "&limit=8"
	searchReferer = "http://testserver/news?tab=1&q=" + typedText + "&faq=2"
	hiddenReferer = "http://testserver/news?tab=1&q=[REDACTED]&faq=2"
)

func serveSearch(router *gin.Engine, target string) {
	request := httptest.NewRequestWithContext(context.Background(), http.MethodGet, target, http.NoBody)
	request.Header.Set("Referer", searchReferer)
	router.ServeHTTP(httptest.NewRecorder(), request)
}

func TestSearchTextSpanHidesTheExportedQuery(t *testing.T) {
	gin.SetMode(gin.TestMode)
	for target, want := range map[string]string{
		searchTarget:                 "q=[REDACTED]&limit=8",
		"/api/v1/news?faq=a&limit=8": "faq=a&limit=8",
	} {
		recorder := tracetest.NewSpanRecorder()
		provider := sdktrace.NewTracerProvider(sdktrace.WithSpanProcessor(recorder))
		router := gin.New()
		router.Use(otelgin.Middleware("gateway", otelgin.WithTracerProvider(provider)), SearchTextSpan())
		router.GET("/api/v1/*path", func(c *gin.Context) { c.Status(http.StatusOK) })

		serveSearch(router, target)

		spans := recorder.Ended()
		if len(spans) != 1 {
			t.Fatalf("expected one server span, got %d", len(spans))
		}
		query := ""
		for _, item := range spans[0].Attributes() {
			if strings.Contains(item.Value.String(), typedText) {
				t.Fatalf("attribute %s holds the search text: %s", item.Key, item.Value.String())
			}
			if string(item.Key) == "url.query" {
				query = item.Value.AsString()
			}
		}
		if query != want {
			t.Fatalf("url.query = %q, want %q", query, want)
		}
	}
}

type captureTransport struct {
	mu     sync.Mutex
	events []*sentry.Event
}

func (c *captureTransport) SendEvent(event *sentry.Event) {
	c.mu.Lock()
	defer c.mu.Unlock()
	c.events = append(c.events, event)
}
func (*captureTransport) Flush(time.Duration) bool              { return true }
func (*captureTransport) FlushWithContext(context.Context) bool { return true }
func (*captureTransport) Configure(sentry.ClientOptions)        {}
func (*captureTransport) Close()                                {}

func TestScrubSentryEventHidesTheExportedRequest(t *testing.T) {
	gin.SetMode(gin.TestMode)
	transport := &captureTransport{}
	client, err := sentry.NewClient(sentry.ClientOptions{
		Dsn:                    "https://public@localhost/1",
		Transport:              transport,
		EnableTracing:          true,
		TracesSampleRate:       1,
		BeforeSend:             ScrubSentryEvent,
		BeforeSendTransaction:  ScrubSentryEvent,
		DisableTelemetryBuffer: true,
	})
	if err != nil {
		t.Fatal(err)
	}
	previous := sentry.CurrentHub().Client()
	sentry.CurrentHub().BindClient(client)
	t.Cleanup(func() {
		sentry.CurrentHub().BindClient(previous)
		client.Close()
	})

	router := gin.New()
	router.Use(sentrygin.New(sentrygin.Options{}))
	router.GET("/api/v1/*path", func(c *gin.Context) {
		sentrygin.GetHubFromContext(c).CaptureException(errors.New("search failed"))
		c.Status(http.StatusOK)
	})

	serveSearch(router, searchTarget)

	if len(transport.events) != 2 {
		t.Fatalf("expected an error and a transaction, got %d events", len(transport.events))
	}
	for _, event := range transport.events {
		payload, marshalErr := json.Marshal(event)
		if marshalErr != nil {
			t.Fatal(marshalErr)
		}
		if strings.Contains(string(payload), typedText) {
			t.Fatalf("event holds the search text: %s", payload)
		}
		// Sentry orders the parameters before the event reaches BeforeSend.
		if event.Request.QueryString != "limit=8&q=[REDACTED]" {
			t.Fatalf("query string = %q", event.Request.QueryString)
		}
		if got := event.Request.Headers["Referer"]; got != hiddenReferer {
			t.Fatalf("referer = %q", got)
		}
	}
}

func TestScrubSentryEventKeepsAnEventWithoutARequest(t *testing.T) {
	event := &sentry.Event{Message: "started"}

	if got := ScrubSentryEvent(event, nil); got != event || got.Message != "started" {
		t.Fatalf("event changed: %+v", got)
	}
}

func TestRecoveryDumpHoldsNoSearchText(t *testing.T) {
	gin.SetMode(gin.TestMode)
	var output bytes.Buffer
	router := gin.New()
	router.Use(gin.RecoveryWithWriter(SearchTextFreeWriter(&output)))
	router.GET("/api/v1/*path", func(*gin.Context) { panic(http.ErrAbortHandler) })

	serveSearch(router, searchTarget)

	dump := output.String()
	if strings.Contains(dump, typedText) {
		t.Fatalf("dump holds the search text: %s", dump)
	}
	for _, kept := range []string{"/api/v1/search?q=[REDACTED]&limit=8", hiddenReferer} {
		if !strings.Contains(dump, kept) {
			t.Fatalf("dump lost %q: %s", kept, dump)
		}
	}
}

type failingWriter struct{}

func (failingWriter) Write([]byte) (int, error) { return 0, errors.New("closed") }

func TestSearchTextFreeWriterReportsTheTargetFailure(t *testing.T) {
	if n, err := SearchTextFreeWriter(failingWriter{}).Write([]byte("x")); n != 0 || err == nil {
		t.Fatalf("write = %d, %v", n, err)
	}
}

func TestSearchTextFreeWriterHidesEverySearchParameter(t *testing.T) {
	for _, name := range []string{"q", "search", "query", "full_name", "location", "loc", "Q", "Full_Name"} {
		var output bytes.Buffer
		line := "GET /api/v1/items?" + name + "=" + typedText + "&limit=8 HTTP/1.1"
		if _, err := SearchTextFreeWriter(&output).Write([]byte(line)); err != nil {
			t.Fatal(err)
		}
		if want := "GET /api/v1/items?" + name + "=[REDACTED]&limit=8 HTTP/1.1"; output.String() != want {
			t.Errorf("written %q, want %q", output.String(), want)
		}
	}
}

// What encodeURIComponent leaves as it is and `: $ , +` as axios sends them, and
// the same words after encodeURIComponent: the apostrophe stays raw there.
func TestSearchTextIsHiddenWhateverTheClientLeftUnencoded(t *testing.T) {
	for _, value := range []string{
		"O'Brien(b)!c*d~e-f_g.h:i$j,k+l",
		"O'Brien(b)!c*d~e-f_g.h%3Ai%24j%2Ck%2Bl",
	} {
		event := &sentry.Event{Request: &sentry.Request{Headers: map[string]string{
			"Referer": "https://host.test/news?q=" + value + "&page=2",
		}}}
		if got, want := ScrubSentryEvent(event, nil).Request.Headers["Referer"], "https://host.test/news?q=[REDACTED]&page=2"; got != want {
			t.Errorf("referer = %q, want %q", got, want)
		}
		var output bytes.Buffer
		if _, err := SearchTextFreeWriter(&output).Write([]byte("GET /api/v1/items?q=" + value + " HTTP/1.1")); err != nil {
			t.Fatal(err)
		}
		if want := "GET /api/v1/items?q=[REDACTED] HTTP/1.1"; output.String() != want {
			t.Errorf("written %q, want %q", output.String(), want)
		}
	}
}

// A sign-in redirect carries the address it returns to, percent-encoded.
func TestSearchTextInsideAReturnAddressIsHidden(t *testing.T) {
	for address, want := range map[string]string{
		"/login?redirect=%2Fnews%3Fq%3DO%2527Brien%2526b%26page%3D2":    "/login?redirect=%2Fnews%3Fq%3D[REDACTED]%26page%3D2",
		"/login?redirect=%2fnews%3fpage%3d2%26full_name%3dAnna+P%23top": "/login?redirect=%2fnews%3fpage%3d2%26full_name%3d[REDACTED]%23top",
	} {
		event := &sentry.Event{Request: &sentry.Request{Headers: map[string]string{"Referer": "https://host.test" + address}}}
		if got := ScrubSentryEvent(event, nil).Request.Headers["Referer"]; got != "https://host.test"+want {
			t.Errorf("referer = %q, want %q", got, "https://host.test"+want)
		}
		var output bytes.Buffer
		if _, err := SearchTextFreeWriter(&output).Write([]byte("GET " + address + " HTTP/1.1")); err != nil {
			t.Fatal(err)
		}
		if got := output.String(); got != "GET "+want+" HTTP/1.1" {
			t.Errorf("written %q, want %q", got, "GET "+want+" HTTP/1.1")
		}
	}
}
