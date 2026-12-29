//go:build contract

package hub

import (
	"context"
	"encoding/json"
	"go/ast"
	"go/parser"
	"go/token"
	"maps"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"slices"
	"strconv"
	"testing"

	"github.com/nats-io/nats.go"
	"github.com/stretchr/testify/require"
)

// Python's WsHubClient and NatsTaskBroker generated these bytes in the
// consumer job. The JetStream transport is captured; no NATS server is used.
type auditWireEvent struct {
	Subject string            `json:"subject"`
	Wire    string            `json:"wire"`
	Headers map[string]string `json:"headers"`
}

type auditWireFixture struct {
	TestHMACKey string           `json:"test_hmac_key"`
	Events      []auditWireEvent `json:"events"`
}

type auditRoomAuth struct {
	invalidations [][2]string
	refreshes     [][2]string
}

func (a *auditRoomAuth) CanJoinRoom(context.Context, string, string) bool { return false }
func (a *auditRoomAuth) Invalidate(user, room string) {
	a.invalidations = append(a.invalidations, [2]string{user, room})
}
func (a *auditRoomAuth) RefreshRoomAuthorization(_ context.Context, user, room string) (bool, error) {
	a.refreshes = append(a.refreshes, [2]string{user, room})
	return false, nil
}

// Bind the captured subjects to the production subscriptions as well as the
// handlers. This source check does not simulate a live JetStream subscription.
// It returns the subject bound to each cache-invalidation handler variable:
// invHandler carries pure invalidations and revocationHandler carries room
// revocations (evict_room).
func auditInvalidationSubscriptions(t *testing.T) map[string]string {
	t.Helper()
	file, err := parser.ParseFile(token.NewFileSet(), "hub.go", nil, 0)
	require.NoError(t, err)
	subjects := map[string]string{}
	handlerBound := map[string]bool{}
	// The two invalidation classes are bound in their own helpers so that
	// SubscribeToNATS stays within the cognitive-complexity budget.
	bindingFunctions := map[string]bool{"subscribeCacheInvalidation": true, "subscribeCacheRevocation": true}
	for _, declaration := range file.Decls {
		fn, ok := declaration.(*ast.FuncDecl)
		if !ok || fn.Body == nil || !bindingFunctions[fn.Name.Name] {
			continue
		}
		ast.Inspect(fn.Body, func(node ast.Node) bool {
			if assignment, ok := node.(*ast.AssignStmt); ok && len(assignment.Lhs) == 1 && len(assignment.Rhs) == 1 {
				name, nameOK := assignment.Lhs[0].(*ast.Ident)
				call, callOK := assignment.Rhs[0].(*ast.CallExpr)
				if nameOK && callOK && (name.Name == "invHandler" || name.Name == "revocationHandler") {
					selector, selectorOK := call.Fun.(*ast.SelectorExpr)
					if selectorOK {
						receiver, receiverOK := selector.X.(*ast.Ident)
						handlerBound[name.Name] = receiverOK && receiver.Name == "h" && selector.Sel.Name == "handleCacheInvalidation"
					}
				}
			}
			call, ok := node.(*ast.CallExpr)
			if !ok || len(call.Args) < 2 {
				return true
			}
			selector, ok := call.Fun.(*ast.SelectorExpr)
			if !ok || selector.Sel.Name != "Subscribe" {
				return true
			}
			js, ok := selector.X.(*ast.SelectorExpr)
			if !ok || js.Sel.Name != "js" {
				return true
			}
			receiver, ok := js.X.(*ast.Ident)
			handler, handlerOK := call.Args[1].(*ast.Ident)
			subject, subjectOK := call.Args[0].(*ast.BasicLit)
			if ok && receiver.Name == "h" && handlerOK && (handler.Name == "invHandler" || handler.Name == "revocationHandler") && subjectOK && subject.Kind == token.STRING {
				value, err := strconv.Unquote(subject.Value)
				require.NoError(t, err)
				subjects[handler.Name] = value
			}
			return true
		})
	}
	require.True(t, handlerBound["invHandler"], "pure invalidation subscription must bind the production handler")
	require.True(t, handlerBound["revocationHandler"], "revocation subscription must bind the production handler")
	require.Equal(t, map[string]string{
		"invHandler":        "cache.invalidate",
		"revocationHandler": "cache.revoke",
	}, subjects, "each invalidation class must have exactly one production subscription")
	return subjects
}

// The presence artifact lies next to the cache-invalidation one.
type presenceWireFixture struct {
	auditWireFixture
	ReportPath    string   `json:"report_path"`
	ReportFields  []string `json:"report_fields"`
	ChangeFields  []string `json:"change_fields"`
	UserKeyPrefix string   `json:"user_key_prefix"`
}

func TestPythonPresenceWire(t *testing.T) {
	path := os.Getenv("WS_HUB_WIRE_FIXTURES")
	require.NotEmpty(t, path, "the Python producer artifact is required")
	data, err := os.ReadFile(filepath.Join(filepath.Dir(path), "ws-hub-presence.json"))
	require.NoError(t, err)
	var fixture presenceWireFixture
	require.NoError(t, json.Unmarshal(data, &fixture))
	require.NotEmpty(t, fixture.TestHMACKey, "per-run test key is required")
	require.Len(t, fixture.Events, 1)
	require.Equal(t, presenceSubject, fixture.Events[0].Subject)
	require.Equal(t, presenceUserKeyPrefix, fixture.UserKeyPrefix, "the backend reads the keys the hub writes")

	const user = "11111111-1111-1111-1111-111111111111"
	const viewer = "33333333-3333-3333-3333-333333333333"
	h := newNatsTestHub(&auditRoomAuth{}, fixture.TestHMACKey, 10)
	client := &Client{Send: make(chan []byte, 4)}
	h.clientsByUserID = map[string]map[*Client]struct{}{viewer: {client: {}}}

	h.deliverPresence(context.Background(), []byte(fixture.Events[0].Wire))

	require.Len(t, client.Send, 1, "the hub accepts the backend's signature")
	require.JSONEq(t, `{"type":"presence","user_id":"`+user+`","active":true,"last_seen":"2026-12-27T18:00:00+00:00"}`, string(<-client.Send))

	var tampered map[string]any
	require.NoError(t, json.Unmarshal([]byte(fixture.Events[0].Wire), &tampered))
	content, ok := tampered["data"].(map[string]any)
	require.True(t, ok)
	content["active"] = false
	body, err := json.Marshal(tampered)
	require.NoError(t, err)
	h.deliverPresence(context.Background(), body)
	require.Empty(t, client.Send, "a tampered body must be rejected")

	var sent map[string][]map[string]any
	backend := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != fixture.ReportPath || json.NewDecoder(r.Body).Decode(&sent) != nil {
			w.WriteHeader(http.StatusNotFound)
			return
		}
		w.WriteHeader(http.StatusNoContent)
	}))
	defer backend.Close()
	reporter := &InternalAPIAuthClient{baseURL: backend.URL, httpClient: backend.Client()}
	require.NoError(t, reporter.ReportPresence(context.Background(),
		[]PresenceChange{{UserID: user, SessionIDs: []string{}, Connected: true}}))
	require.Equal(t, fixture.ReportFields, slices.Sorted(maps.Keys(sent)))
	require.Len(t, sent["changes"], 1)
	require.Equal(t, fixture.ChangeFields, slices.Sorted(maps.Keys(sent["changes"][0])))
}

func TestPythonCacheInvalidationWire(t *testing.T) {
	path := os.Getenv("WS_HUB_WIRE_FIXTURES")
	require.NotEmpty(t, path, "the Python producer artifact is required")
	data, err := os.ReadFile(path)
	require.NoError(t, err)
	var fixture auditWireFixture
	require.NoError(t, json.Unmarshal(data, &fixture))
	require.NotEmpty(t, fixture.TestHMACKey, "per-run test key is required")
	require.Len(t, fixture.Events, 3)
	subjects := auditInvalidationSubscriptions(t)

	const user = "11111111-1111-1111-1111-111111111111"
	const room = "22222222-2222-2222-2222-222222222222"
	cases := []struct {
		name, room, messageID, handler string
		evict                          bool
	}{
		{"room", room, "contract-room", "invHandler", false},
		{"user-wide", "", "contract-user-wide", "invHandler", false},
		{"eviction", room, "contract-eviction", "revocationHandler", true},
	}

	oldAck, oldTerm := jetStreamAckFunc, jetStreamTermFunc
	defer func() { jetStreamAckFunc, jetStreamTermFunc = oldAck, oldTerm }()
	for i, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			event := fixture.Events[i]
			require.Equal(t, subjects[tc.handler], event.Subject,
				"the Python publisher must use the subject its production consumer reads")
			require.Equal(t, tc.messageID, event.Headers["Nats-Msg-Id"])
			auth := &auditRoomAuth{}
			h := newNatsTestHub(auth, fixture.TestHMACKey, 10)
			ack, term := 0, 0
			jetStreamAckFunc = func(*nats.Msg) error { ack++; return nil }
			jetStreamTermFunc = func(*nats.Msg) error { term++; return nil }

			h.handleCacheInvalidation(context.Background())(&nats.Msg{
				Subject: event.Subject, Data: []byte(event.Wire),
			})
			require.Equal(t, 1, ack)
			require.Zero(t, term)
			if tc.evict {
				require.Equal(t, [][2]string{{user, tc.room}}, auth.refreshes)
				require.Empty(t, auth.invalidations)
			} else {
				require.Equal(t, [][2]string{{user, tc.room}}, auth.invalidations)
				require.Empty(t, auth.refreshes)
			}

			// Preserve the original signature while changing a valid field.
			var tampered map[string]any
			require.NoError(t, json.Unmarshal([]byte(event.Wire), &tampered))
			content, ok := tampered["data"].(map[string]any)
			require.True(t, ok)
			content["user_id"] = "33333333-3333-3333-3333-333333333333"
			body, err := json.Marshal(tampered)
			require.NoError(t, err)
			auth.invalidations, auth.refreshes = nil, nil
			h.handleCacheInvalidation(context.Background())(&nats.Msg{
				Subject: event.Subject, Data: body,
			})
			require.Equal(t, 1, ack, "tampered body must not be acknowledged")
			require.Equal(t, 1, term, "tampered body must be rejected")
			require.Empty(t, auth.invalidations)
			require.Empty(t, auth.refreshes)
		})
	}
}
