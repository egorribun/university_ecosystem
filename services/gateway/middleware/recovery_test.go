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

	"github.com/gin-gonic/gin"
)

// serveRecovered answers one GET through Recovery and returns, once the server
// is done, the status, the body, the error the client saw and the log.
func serveRecovered(t *testing.T, route, target string, handler gin.HandlerFunc) (int, string, string, error) {
	t.Helper()
	gin.SetMode(gin.TestMode)
	var output bytes.Buffer
	router := gin.New()
	router.Use(Recovery(slog.New(slog.NewJSONHandler(&output, nil))))
	router.GET(route, handler)
	server := httptest.NewServer(router)
	defer server.Close()

	request, err := http.NewRequestWithContext(context.Background(), http.MethodGet, server.URL+target, http.NoBody)
	if err != nil {
		t.Fatal(err)
	}
	status, body := 0, []byte(nil)
	response, err := server.Client().Do(request)
	if err == nil && response != nil {
		status = response.StatusCode
		body, err = io.ReadAll(response.Body)
		if closeErr := response.Body.Close(); closeErr != nil {
			t.Fatal(closeErr)
		}
	}
	// Close waits for the handler, so the log is complete and no longer written.
	server.Close()
	return status, string(body), output.String(), err
}

func requireLogged(t *testing.T, logged string, parts ...string) {
	t.Helper()
	for _, part := range parts {
		if !strings.Contains(logged, part) {
			t.Errorf("log lacks %q: %s", part, logged)
		}
	}
	if strings.Contains(logged, typedText) {
		t.Errorf("log holds what the client typed: %s", logged)
	}
}

func TestRecoveryAnswers500AndNamesThePanicWithoutItsWords(t *testing.T) {
	status, body, logged, err := serveRecovered(t, "/items/:name", "/items/"+typedText+"?q="+typedText, func(c *gin.Context) {
		panic(errors.New("cannot read " + c.Request.URL.String()))
	})

	if err != nil || status != http.StatusInternalServerError || body != "" {
		t.Errorf("answer = %d %q, %v", status, body, err)
	}
	requireLogged(t, logged,
		`"level":"ERROR"`, `"msg":"Panic recovered"`, `"panic":"*errors.errorString"`,
		`"method":"GET"`, `"route":"/items/:name"`, "recovery_test.go",
	)
}

func TestRecoveryKeepsTheMessageOfARuntimeFault(t *testing.T) {
	status, _, logged, err := serveRecovered(t, "/items", "/items", func(*gin.Context) {
		var value any = 1
		_ = value.(string)
	})

	if err != nil || status != http.StatusInternalServerError {
		t.Errorf("answer = %d, %v", status, err)
	}
	requireLogged(t, logged, `"panic":"interface conversion: interface {} is int, not string"`)
}

func TestRecoveryBreaksOffAnAnswerThatBegan(t *testing.T) {
	status, body, logged, err := serveRecovered(t, "/items", "/items", func(c *gin.Context) {
		c.String(http.StatusOK, "half")
		c.Writer.Flush()
		panic("lost the " + typedText)
	})

	if !errors.Is(err, io.ErrUnexpectedEOF) || status != http.StatusOK || body != "half" {
		t.Errorf("answer = %d %q, %v", status, body, err)
	}
	requireLogged(t, logged, `"panic":"string"`)
}

func TestRecoveryHandsAnAbortedResponseToTheServer(t *testing.T) {
	status, _, logged, err := serveRecovered(t, "/items", "/items", func(*gin.Context) {
		panic(http.ErrAbortHandler)
	})

	// Swallowed, it would have left gin's empty 200.
	if !errors.Is(err, io.EOF) || status != 0 {
		t.Errorf("answer = %d, %v", status, err)
	}
	if logged != "" {
		t.Errorf("an aborted response was logged: %s", logged)
	}
}

func TestRecoveryLeavesAHealthyAnswerAlone(t *testing.T) {
	status, body, logged, err := serveRecovered(t, "/items", "/items", func(c *gin.Context) {
		c.String(http.StatusAccepted, "whole")
	})

	if err != nil || status != http.StatusAccepted || body != "whole" || logged != "" {
		t.Errorf("answer = %d %q, %v; log %q", status, body, err, logged)
	}
}

func TestRecoveryFallsBackToDefaultLoggerWhenNil(t *testing.T) {
	gin.SetMode(gin.TestMode)
	var output bytes.Buffer
	previous := slog.Default()
	slog.SetDefault(slog.New(slog.NewJSONHandler(&output, nil)))
	t.Cleanup(func() { slog.SetDefault(previous) })

	router := gin.New()
	router.Use(Recovery(nil))
	router.GET("/items", func(*gin.Context) {
		panic(errors.New("cannot read " + typedText))
	})
	server := httptest.NewServer(router)
	defer server.Close()

	request, err := http.NewRequestWithContext(context.Background(), http.MethodGet, server.URL+"/items", http.NoBody)
	if err != nil {
		t.Fatal(err)
	}
	status, body := 0, []byte(nil)
	response, err := server.Client().Do(request)
	if err == nil && response != nil {
		status = response.StatusCode
		body, err = io.ReadAll(response.Body)
		if closeErr := response.Body.Close(); closeErr != nil {
			t.Fatal(closeErr)
		}
	}
	server.Close()

	if err != nil || status != http.StatusInternalServerError || string(body) != "" {
		t.Errorf("answer = %d %q, %v", status, string(body), err)
	}
	requireLogged(t, output.String(), `"msg":"Panic recovered"`, `"panic":"*errors.errorString"`)
}

func TestRecoveryLogsARequestIDOnlyInItsUUIDForm(t *testing.T) {
	const id = "3f8b2c1a-9d47-4e06-a5b3-7c1e0f2d8a64"
	for sent, want := range map[string]bool{id: true, typedText: false, id + "\nforged": false, "": false} {
		var output bytes.Buffer
		gin.SetMode(gin.TestMode)
		router := gin.New()
		router.Use(Recovery(slog.New(slog.NewJSONHandler(&output, nil))))
		router.GET("/items", func(*gin.Context) {
			panic("failed")
		})
		request := httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/items", http.NoBody)
		request.Header["X-Request-Id"] = []string{sent}

		router.ServeHTTP(httptest.NewRecorder(), request)

		logged := output.String()
		if strings.Contains(logged, `"request_id":"`+id+`"`) != want || strings.Contains(logged, "request_id") != want {
			t.Errorf("X-Request-ID %q logged as %s", sent, logged)
		}
	}
}
