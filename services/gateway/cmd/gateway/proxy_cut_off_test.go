package main

import (
	"bufio"
	"encoding/json"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"
)

// cutOffProxies are the two reverse proxies of the gateway.
var cutOffProxies = []struct{ name, path, route, message string }{
	{"backend", "/api/v1/news", "/api/v1/*path", "Proxy answer cut off"},
	{"ws-hub", "/ws/rooms", "/ws/*path", "WS Hub Proxy answer cut off"},
}

func logRecords(t *testing.T, output string) []map[string]any {
	t.Helper()
	var records []map[string]any
	for line := range strings.Lines(output) {
		record := map[string]any{}
		if json.Unmarshal([]byte(line), &record) == nil {
			records = append(records, record)
		}
	}
	return records
}

// The status line is out when the backend breaks off, so the error handler does
// not see it: the report has to come from the copy of the body.
func TestAnswerTheBackendBreaksOffIsReportedAsAnError(t *testing.T) {
	for _, proxied := range cutOffProxies {
		t.Run(proxied.name, func(t *testing.T) {
			output, logger := captureProcessLogs(t)
			forwarded := make(chan http.Header, 1)
			backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				forwarded <- r.Header.Clone()
				_, err := io.WriteString(w, "row-1\n")
				assert.NoError(t, err)
				assert.NoError(t, http.NewResponseController(w).Flush())
				panic(http.ErrAbortHandler)
			}))
			t.Cleanup(backend.Close)
			cfg := panicTestConfig(t, backend.URL)
			cfg.WsHubURL = backend.URL
			server := httptest.NewServer(setupPanicTestRouter(t, cfg, logger))
			t.Cleanup(server.Close)
			request, token := signedInRequest(t, http.MethodGet, server.URL+proxied.path+"?q="+privateSearch)
			requestID := uuid.NewString()
			request.Header.Set("X-Request-ID", requestID)

			requireBrokenResponse(t, request)

			var reports []map[string]any
			for _, record := range logRecords(t, output.String()) {
				if record["msg"] == proxied.message {
					reports = append(reports, record)
				}
			}
			require.Len(t, reports, 1, output.String())
			assert.Equal(t, "ERROR", reports[0]["level"])
			assert.Equal(t, requestID, reports[0]["request_id"])
			assert.Equal(t, proxied.route, reports[0]["route"])
			assert.Equal(t, "*errors.errorString", reports[0]["error_type"])
			assert.Equal(t, "other", reports[0]["error_reason"])
			assert.InDelta(t, http.StatusOK, reports[0]["status"], 0)
			// The ws route signs nothing, so the signature is checked where there is one.
			private := []string{
				token, privateUser, privateSession, privateSearch,
				privateCookie, privateCSRF, privateCapability, privateBody,
			}
			if signature := receive(t, forwarded).Get("X-Internal-Signature"); signature != "" {
				private = append(private, signature)
			}
			for _, value := range private {
				assert.NotContains(t, output.String(), value)
			}
		})
	}
}

func TestAnswerTheClientLeavesIsNotReported(t *testing.T) {
	for _, proxied := range cutOffProxies {
		t.Run(proxied.name, func(t *testing.T) {
			output, logger := captureProcessLogs(t)
			backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				_, err := io.WriteString(w, "row-1\n")
				assert.NoError(t, err)
				assert.NoError(t, http.NewResponseController(w).Flush())
				<-r.Context().Done()
			}))
			t.Cleanup(backend.Close)
			cfg := panicTestConfig(t, backend.URL)
			cfg.WsHubURL = backend.URL
			raised := make(chan any, 1)
			server := httptest.NewServer(reportPanics(setupPanicTestRouter(t, cfg, logger), raised))
			t.Cleanup(server.Close)
			request, _ := signedInRequest(t, http.MethodGet, server.URL+proxied.path)
			client := &http.Client{Transport: &http.Transport{DisableKeepAlives: true}}
			response, err := client.Do(request)
			require.NoError(t, err)
			first := make([]byte, len("row-1\n"))
			_, err = io.ReadFull(response.Body, first)
			require.NoError(t, err)

			require.NoError(t, response.Body.Close())

			// The proxy gives the copy up with this panic once the client is gone.
			assert.Equal(t, http.ErrAbortHandler, receive(t, raised))
			for _, record := range logRecords(t, output.String()) {
				assert.NotEqual(t, "ERROR", record["level"], record)
			}
		})
	}
}

// The hook that watches bodies must leave an upgraded connection alone.
func TestUpgradedConnectionStillCarriesBothDirections(t *testing.T) {
	_, logger := captureProcessLogs(t)
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		connection, buffered, err := http.NewResponseController(w).Hijack()
		if !assert.NoError(t, err) {
			return
		}
		defer func() { assert.NoError(t, connection.Close()) }()
		_, err = buffered.WriteString("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
		assert.NoError(t, err)
		assert.NoError(t, buffered.Flush())
		line, err := buffered.ReadString('\n')
		assert.NoError(t, err)
		_, err = buffered.WriteString("echo " + line)
		assert.NoError(t, err)
		assert.NoError(t, buffered.Flush())
	}))
	t.Cleanup(backend.Close)
	cfg := panicTestConfig(t, backend.URL)
	cfg.WsHubURL = backend.URL
	server := httptest.NewServer(setupPanicTestRouter(t, cfg, logger))
	t.Cleanup(server.Close)
	request, err := http.NewRequestWithContext(t.Context(), http.MethodGet, server.URL+"/ws/rooms", http.NoBody)
	require.NoError(t, err)
	request.Header.Set("Connection", "Upgrade")
	request.Header.Set("Upgrade", "websocket")

	response, err := http.DefaultClient.Do(request)

	require.NoError(t, err)
	if response == nil {
		t.Fatal("the gateway returned no response")
	}
	defer func() { assert.NoError(t, response.Body.Close()) }()
	require.Equal(t, http.StatusSwitchingProtocols, response.StatusCode)
	upgraded, ok := response.Body.(io.ReadWriteCloser)
	require.True(t, ok)
	_, err = io.WriteString(upgraded, "ping\n")
	require.NoError(t, err)
	answer, err := bufio.NewReader(upgraded).ReadString('\n')
	require.NoError(t, err)
	assert.Equal(t, "echo ping\n", answer)
}
