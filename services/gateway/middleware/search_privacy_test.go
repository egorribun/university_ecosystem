package middleware

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"maps"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"slices"
	"strings"
	"sync"
	"syscall"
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
func (c *captureTransport) snapshot() []*sentry.Event {
	c.mu.Lock()
	defer c.mu.Unlock()
	return slices.Clone(c.events)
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

	events := transport.snapshot()
	if len(events) != 2 {
		t.Fatalf("expected an error and a transaction, got %d events", len(events))
	}
	for _, event := range events {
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

	if got := ScrubSentryEvent(event, nil); got == nil || got != event || got.Message != "started" {
		t.Fatalf("event changed: %+v", got)
	}
}

func TestScrubSentryEventIgnoresANilEvent(t *testing.T) {
	if got := ScrubSentryEvent(nil, nil); got != nil {
		t.Fatalf("expected nil, got %+v", got)
	}
}

func scrubbedReferer(t *testing.T, address string) string {
	t.Helper()
	event := &sentry.Event{Request: &sentry.Request{Headers: map[string]string{"Referer": address}}}
	got := ScrubSentryEvent(event, nil)
	if got == nil || got.Request == nil {
		t.Fatalf("ScrubSentryEvent returned nil event or request for %q", address)
		return ""
	}
	return got.Request.Headers["Referer"]
}

func TestScrubSentryEventHidesEverySearchParameter(t *testing.T) {
	for _, name := range []string{"q", "search", "query", "full_name", "location", "loc", "Q", "Full_Name"} {
		address := "https://host.test/items?" + name + "=" + typedText + "&limit=8"
		if got, want := scrubbedReferer(t, address), "https://host.test/items?"+name+"=[REDACTED]&limit=8"; got != want {
			t.Errorf("referer = %q, want %q", got, want)
		}
	}
}

// A browser sends the address of the page along with its query, so a token or a
// code in it must not travel on as part of the Referer.
func TestScrubSentryEventHidesCredentialsOfTheReferer(t *testing.T) {
	pass := "zz"
	for address, want := range map[string]string{
		"https://host.test/confirm?token=zz&page=2":       "https://host.test/confirm?token=[REDACTED]&page=2",
		"https://host.test/ws/chat?ticket=zz":             "https://host.test/ws/chat?ticket=[REDACTED]",
		"https://host.test/cb?code=zz&Signature=zz":       "https://host.test/cb?code=[REDACTED]&Signature=[REDACTED]",
		"https://host.test/file?capability=zz&X=1":        "https://host.test/file?capability=[REDACTED]&X=1",
		"https://host.test/file?X-Amz-Signature=zz":       "https://host.test/file?X-Amz-Signature=[REDACTED]",
		"https://host.test/reset-password#token=zz":       "https://host.test/reset-password",
		"https://host.test/news?page=2#access_token=zz":   "https://host.test/news?page=2",
		"https://host.test/news":                          "https://host.test/news",
		"https://user:" + pass + "@host.test/news?page=2": "https://host.test/news?page=2",
		"https://u:" + pass + "@word@host.test/news":      "https://host.test/news",
		"https://user@host.test":                          "https://host.test",
		"https://host.test/users/a@b.com":                 "https://host.test/users/a@b.com",
		"/relative/path":                                  "/relative/path",
	} {
		if got := scrubbedReferer(t, address); got != want {
			t.Errorf("referer of %q = %q, want %q", address, got, want)
		}
	}
}

// The error tracker keeps the shape of a request, never what could stand for the
// person who sent it.
func TestScrubSentryEventKeepsOnlyHeadersWithoutCredentials(t *testing.T) {
	kept := map[string]string{
		"Accept": "text/csv", "Content-Length": "7", "Content-Type": "application/json", "Host": "host.test",
		"Origin": "https://host.test", "User-Agent": "browser", "X-Request-Id": "request",
	}
	event := &sentry.Event{Request: &sentry.Request{
		Cookies: "a=zz", Data: "zz-body", QueryString: "limit=8",
		Headers: map[string]string{
			"Accept-Language": "zz", "Authorization": "zz", "Cookie": "zz", "X-Csrf-Token": "zz",
			"X-File-Processing-Capability": "zz", "X-Internal-Signature": "zz", "X-Profile-Cache-Envelope": "zz",
			"X-Session-Id": "zz", "X-Tenant-Id": "zz", "X-User-Id": "zz",
		},
	}}
	for name, value := range kept {
		event.Request.Headers[name] = value
	}

	scrubbed := ScrubSentryEvent(event, nil)
	if scrubbed == nil || scrubbed.Request == nil {
		t.Fatal("ScrubSentryEvent returned nil event or request")
		return
	}
	request := scrubbed.Request

	if !maps.Equal(request.Headers, kept) {
		t.Errorf("headers = %v, want %v", request.Headers, kept)
	}
	if request.Cookies != "" || request.Data != "" || request.QueryString != "limit=8" {
		t.Errorf("cookies %q, body %q, query %q", request.Cookies, request.Data, request.QueryString)
	}
}

func TestScrubSentryEventNamesAPanicWithoutItsWords(t *testing.T) {
	runtimeFault := func() (recovered any) {
		defer func() { recovered = recover() }()
		var value any = 1
		_ = value.(string)
		return nil
	}()
	words := "cannot read " + typedText

	message := ScrubSentryEvent(&sentry.Event{Message: words}, &sentry.EventHint{RecoveredException: words})
	wrapped := ScrubSentryEvent(
		&sentry.Event{Exception: []sentry.Exception{{Type: "*errors.errorString", Value: words}, {Type: "*fmt.wrapError", Value: words}}},
		&sentry.EventHint{RecoveredException: errors.New(words)},
	)
	fault := ScrubSentryEvent(&sentry.Event{Exception: []sentry.Exception{{Value: "before"}}}, &sentry.EventHint{RecoveredException: runtimeFault})
	reported := ScrubSentryEvent(&sentry.Event{Exception: []sentry.Exception{{Value: "search failed"}}}, &sentry.EventHint{})
	if message == nil || wrapped == nil || fault == nil || reported == nil {
		t.Fatalf("ScrubSentryEvent returned nil: message=%v wrapped=%v fault=%v reported=%v", message, wrapped, fault, reported)
		return
	}

	if message.Message != "string" || len(message.Exception) != 0 {
		t.Errorf("event of a panic with a string: %q %v", message.Message, message.Exception)
	}
	for _, exception := range wrapped.Exception {
		if exception.Value != "*errors.errorString" || wrapped.Message != "" {
			t.Errorf("event of a panic with an error: %q %q", wrapped.Message, exception.Value)
		}
	}
	if got := fault.Exception[0].Value; got != "interface conversion: interface {} is int, not string" {
		t.Errorf("runtime fault = %q", got)
	}
	if got := reported.Exception[0].Value; got != "search failed" {
		t.Errorf("an error that was reported, not recovered, lost its words: %q", got)
	}
}

func TestScrubSentryEventHidesPanicWordsFromSentryGin(t *testing.T) {
	gin.SetMode(gin.TestMode)
	transport := &captureTransport{}
	client, err := sentry.NewClient(sentry.ClientOptions{
		Dsn:                    "https://public@localhost/1",
		Transport:              transport,
		BeforeSend:             ScrubSentryEvent,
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
	router.GET("/string", func(*gin.Context) {
		panic("failed " + typedText)
	})
	router.GET("/error", func(*gin.Context) {
		panic(errors.New("failed " + typedText))
	})

	serveSearch(router, "/string?q="+typedText)
	serveSearch(router, "/error?q="+typedText)

	events := transport.snapshot()
	if len(events) != 2 {
		t.Fatalf("expected 2 events, got %d", len(events))
	}
	for i, want := range []string{"string", "*errors.errorString"} {
		payload, marshalErr := json.Marshal(events[i])
		if marshalErr != nil {
			t.Fatal(marshalErr)
		}
		text := string(payload)
		if strings.Contains(text, typedText) || strings.Contains(text, "failed ") {
			t.Fatalf("event %d holds panic words: %s", i, text)
		}
		if !strings.Contains(text, want) {
			t.Fatalf("event %d lacks %q: %s", i, want, text)
		}
	}
}

func TestScrubSentryEventDropsAClientThatWentAway(t *testing.T) {
	for name, recovered := range map[string]any{
		"aborted response": http.ErrAbortHandler,
		"broken pipe":      fmt.Errorf("copy: %w", syscall.EPIPE),
		"connection reset": &net.OpError{Op: "write", Err: os.NewSyscallError("write", syscall.ECONNRESET)},
	} {
		if got := ScrubSentryEvent(&sentry.Event{}, &sentry.EventHint{RecoveredException: recovered}); got != nil {
			t.Errorf("%s is reported as a fault of the gateway", name)
		}
	}
}

func TestScrubSentryEventKeepsAFaultThatOnlyWrapsTheAbortSignal(t *testing.T) {
	// net/http breaks a response off for the signal itself, not for a wrapped one.
	for name, recovered := range map[string]any{
		"wrapped signal": fmt.Errorf("handler: %w", http.ErrAbortHandler),
		"other errno":    fmt.Errorf("open: %w", syscall.ENOENT),
		"words":          "broken pipe",
	} {
		if got := ScrubSentryEvent(&sentry.Event{}, &sentry.EventHint{RecoveredException: recovered}); got == nil {
			t.Errorf("%s is not reported", name)
		}
	}
}

func TestSentryRouteNamesTheRouteOfAPanic(t *testing.T) {
	gin.SetMode(gin.TestMode)
	transport := &captureTransport{}
	client, err := sentry.NewClient(sentry.ClientOptions{
		Dsn:                    "https://public@localhost/1",
		Transport:              transport,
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
	router.Use(SentryRoute())
	router.GET("/items/:name", func(*gin.Context) {
		panic("failed")
	})
	serveSearch(router, "/items/first")

	events := transport.snapshot()
	if len(events) != 1 || events[0].Tags["route"] != "/items/:name" {
		t.Errorf("events = %v", events)
	}
}

// What encodeURIComponent leaves as it is and `: $ , +` as axios sends them, and
// the same words after encodeURIComponent: the apostrophe stays raw there.
func TestSearchTextIsHiddenWhateverTheClientLeftUnencoded(t *testing.T) {
	for _, value := range []string{
		"O'Brien(b)!c*d~e-f_g.h:i$j,k+l",
		"O'Brien(b)!c*d~e-f_g.h%3Ai%24j%2Ck%2Bl",
	} {
		got := scrubbedReferer(t, "https://host.test/news?q="+value+"&page=2")
		if want := "https://host.test/news?q=[REDACTED]&page=2"; got != want {
			t.Errorf("referer = %q, want %q", got, want)
		}
	}
}

// A sign-in redirect carries the address it returns to, percent-encoded.
func TestSearchTextInsideAReturnAddressIsHidden(t *testing.T) {
	for address, want := range map[string]string{
		"/login?redirect=%2Fnews%3Fq%3DO%2527Brien%2526b%26page%3D2":    "/login?redirect=%2Fnews%3Fq%3D[REDACTED]%26page%3D2",
		"/login?redirect=%2fnews%3fpage%3d2%26full_name%3dAnna+P%23top": "/login?redirect=%2fnews%3fpage%3d2%26full_name%3d[REDACTED]%23top",
	} {
		if got := scrubbedReferer(t, "https://host.test"+address); got != "https://host.test"+want {
			t.Errorf("referer = %q, want %q", got, "https://host.test"+want)
		}
	}
}
