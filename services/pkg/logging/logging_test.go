package logging

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"net/url"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"testing"
	"time"
)

func TestJSONLoggerRedactsPIIAndSensitiveHeaders(t *testing.T) {
	const (
		email = "student@example.edu"
		phone = "+7 (999) 123-45-67"
		token = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.secret.signature"
	)

	var output bytes.Buffer
	logger := NewJSONLogger(&output, &slog.HandlerOptions{Level: slog.LevelInfo})
	logger.Info("request", "email", email, "phone", phone,
		"Authorization", "Bearer "+token, "Cookie", "session=secret-cookie")

	assertNotContains(t, output.String(), email, phone, token, "secret-cookie")
	assertContains(t, output.String(), "REDACTED")
}

func TestJSONLoggerRedactsMessageText(t *testing.T) {
	var output bytes.Buffer
	logger := NewJSONLogger(&output, nil)
	logger.Info("contact student@example.edu at +7 (999) 123-45-67")

	assertNotContains(t, output.String(), "student@example.edu", "+7 (999) 123-45-67")
}

func TestRedactingHandlerSanitizesRecordMessageBeforeDelegation(t *testing.T) {
	capture := &recordCapture{}
	logger := slog.New(&redactingHandler{next: capture})
	part := "pw-" + "value"
	protectedURL := "https://alice:" + part + "@example.com/?token=" + part
	logger.Info("contact student@example.edu at " + protectedURL)

	assertNotContains(t, capture.record.Message, "student@example.edu", "alice", part)
	assertContains(t, capture.record.Message, "example.com")
}

func TestJSONLoggerRedactsNestedGroupsAndMaps(t *testing.T) {
	const email = "nested@example.edu"
	const token = "nested-token-value"

	var output bytes.Buffer
	logger := NewJSONLogger(&output, nil).WithGroup("request")
	logger.Info("nested",
		slog.Group("identity", slog.String("email", email), slog.String("token", token)),
		slog.Any("headers", map[string]any{
			"authorization": "Bearer " + token,
			"meta":          map[string]any{"email": email},
		}),
	)

	assertNotContains(t, output.String(), email, token)
	assertContains(t, output.String(), "REDACTED")
}

func TestJSONLoggerRedactsBearerAndTokenPatternsInFreeText(t *testing.T) {
	const token = "free-text-token-123"
	var output bytes.Buffer
	logger := NewJSONLogger(&output, nil)
	logger.InfoContext(context.Background(), "upstream response",
		"message", "Authorization: Bearer "+token+" token="+token+
			" contact nested@example.edu +7 (999) 123-45-67",
	)

	assertNotContains(t, output.String(), token, "nested@example.edu", "+7 (999) 123-45-67")
}

func TestJSONLoggerPreservesSafeAttributesAndTimestamp(t *testing.T) {
	var output bytes.Buffer
	logger := NewJSONLogger(&output, nil)
	logger.Info("health", "status", "ready", "count", 2)

	var record map[string]any
	if err := json.Unmarshal(output.Bytes(), &record); err != nil {
		t.Fatalf("decode log record: %v", err)
	}
	if got, ok := record["status"].(string); !ok || got != "ready" {
		t.Fatalf("safe status attribute changed: %#v", record["status"])
	}
	if _, ok := record["time"].(string); !ok {
		t.Fatalf("expected RFC3339 timestamp, got %#v", record["time"])
	}
}

func TestJSONLoggerWithAttrsAndCustomReplacement(t *testing.T) {
	var output bytes.Buffer
	replaced := false
	logger := NewJSONLogger(&output, &slog.HandlerOptions{
		ReplaceAttr: func(_ []string, attr slog.Attr) slog.Attr {
			replaced = true
			if attr.Key == "status" {
				return slog.String(attr.Key, "ready")
			}
			return attr
		},
	}).With("authorization", "opaque-token", "status", "pending")
	logger.Info("with attrs")

	if !replaced {
		t.Fatal("expected caller ReplaceAttr to be invoked")
	}
	assertNotContains(t, output.String(), "opaque-token", "pending")
	assertContains(t, output.String(), "ready")
}

func TestRedactAttrHandlesGroupsLogValuesAndEmptyValues(t *testing.T) {
	group := redactAttr([]string{"request"}, slog.Group("", slog.String("token", "opaque")))
	if got := group.Value.Group(); len(got) != 1 || got[0].Value.String() != redactedValue {
		t.Fatalf("unnamed group was not recursively redacted: %#v", got)
	}

	empty := redactAttr(nil, slog.Group("empty"))
	if empty.Value.Kind() != slog.KindGroup || len(empty.Value.Group()) != 0 {
		t.Fatalf("empty group changed shape: %#v", empty)
	}

	resolved := redactAttr(nil, slog.Any("value", testLogValuer{}))
	if !strings.Contains(resolved.Value.String(), redactedEmail) {
		t.Fatalf("LogValuer value was not resolved and redacted: %#v", resolved)
	}
}

func TestAppendGroupCopiesEachAncestorOnce(t *testing.T) {
	got := appendGroup([]string{"request", "identity"}, "email")
	want := []string{"request", "identity", "email"}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("appendGroup() = %#v, want %#v", got, want)
	}
}

func TestRedactAnyHandlesCommonStructuredValues(t *testing.T) {
	if got := redactAny(nil); got != nil {
		t.Fatalf("nil value changed: %#v", got)
	}
	if got := redactAny(slog.StringValue("nested@example.edu")); got != redactedEmail {
		t.Fatalf("slog.Value was not redacted: %#v", got)
	}
	if got := redactAny(errors.New("failed for nested@example.edu")); got != "failed for "+redactedEmail {
		t.Fatalf("error value was not redacted: %#v", got)
	}
	if got := redactAny(testStringer("nested@example.edu")); got != redactedEmail {
		t.Fatalf("Stringer value was not redacted: %#v", got)
	}

	var nilMap map[string]any
	if got := redactReflect(reflect.ValueOf(nilMap), 0); got != nil {
		t.Fatalf("nil map changed: %#v", got)
	}
	var nilSlice []string
	if got := redactReflect(reflect.ValueOf(nilSlice), 0); got != nil {
		t.Fatalf("nil slice changed: %#v", got)
	}
	if got := redactReflect(reflect.ValueOf([]byte("nested@example.edu")), 0); got != redactedEmail {
		t.Fatalf("byte slice was not redacted: %#v", got)
	}
	if got := redactReflect(reflect.ValueOf([2]string{"nested@example.edu", "safe"}), 0); got == nil || strings.Contains(fmt.Sprint(got), "nested@example.edu") || !strings.Contains(fmt.Sprint(got), redactedEmail) {
		t.Fatalf("array PII was not redacted: %#v", got)
	}
	if got := redactReflect(reflect.ValueOf(time.Date(2026, time.January, 1, 0, 0, 0, 0, time.UTC)), 0); got == nil {
		t.Fatal("struct value was dropped")
	}
	if got := redactReflect(reflect.ValueOf(badJSONStruct{Payload: []byte{0xff}}), 0); got != redactedValue {
		t.Fatalf("unserializable struct was not fail-closed: %#v", got)
	}
	if got := redactReflect(reflect.ValueOf(make(chan int)), 0); got == nil {
		t.Fatal("unsupported value was dropped instead of preserved")
	}
	if got := redactReflect(reflect.Value{}, 0); got != nil {
		t.Fatalf("invalid reflect value changed: %#v", got)
	}
	var nilInterface any
	interfaceHolder := struct{ Value any }{Value: nilInterface}
	if got := redactReflect(reflect.ValueOf(interfaceHolder).Field(0), 0); got != nil {
		t.Fatalf("nil interface changed: %#v", got)
	}
	if got := redactReflect(reflect.ValueOf(42), 0); got != 42 {
		t.Fatalf("numeric value changed: %#v", got)
	}
	if got := redactReflect(reflect.ValueOf(map[int]string{7: "nested@example.edu"}), 0); got == nil || strings.Contains(fmt.Sprint(got), "nested@example.edu") || !strings.Contains(fmt.Sprint(got), redactedEmail) {
		t.Fatalf("numeric-key map PII was not redacted: %#v", got)
	}
	if got := redactReflect(reflect.ValueOf(map[string]string{"nested@example.edu": "safe"}), 0); got == nil || strings.Contains(fmt.Sprint(got), "nested@example.edu") {
		t.Fatalf("map key PII was not redacted: %#v", got)
	}
	if got := redactReflect(reflect.ValueOf([]string{"nested@example.edu", "safe"}), 0); got == nil || strings.Contains(fmt.Sprint(got), "nested@example.edu") || !strings.Contains(fmt.Sprint(got), redactedEmail) {
		t.Fatalf("string slice PII was not redacted: %#v", got)
	}
	if got := redactReflect(reflect.ValueOf((*string)(nil)), 0); got != nil {
		t.Fatalf("nil pointer changed: %#v", got)
	}

	// Unexported string fields can still be sanitized without interfacing the
	// value, so their PII is masked rather than exposed.
	hidden := struct {
		value string
	}{value: "nested@example.edu"}
	if got := redactReflect(reflect.ValueOf(hidden).Field(0), 0); got != redactedEmail {
		t.Fatalf("unexported string was not redacted: %#v", got)
	}
	hiddenNumber := struct {
		value int
	}{value: 42}
	if got := redactReflect(reflect.ValueOf(hiddenNumber).Field(0), 0); got != redactedValue {
		t.Fatalf("unexported number was not redacted: %#v", got)
	}
	hiddenMap := struct {
		value map[hiddenKey]string
	}{value: map[hiddenKey]string{{Value: "email@example.edu"}: "safe"}}
	if got := redactReflect(reflect.ValueOf(hiddenMap).Field(0), 0); got == nil || strings.Contains(fmt.Sprint(got), "email@example.edu") || !strings.Contains(fmt.Sprint(got), "[REDACTED_KEY]") {
		t.Fatalf("unexported map key PII was not redacted: %#v", got)
	}
	hiddenChan := struct {
		value chan int
	}{value: make(chan int)}
	if got := redactReflect(reflect.ValueOf(hiddenChan).Field(0), 0); got != redactedValue {
		t.Fatalf("unexported unsupported value was not redacted: %#v", got)
	}

	deep := any("opaque")
	for index := 0; index < 18; index++ {
		deep = &deep
	}
	if got := redactAny(deep); got != redactedValue {
		t.Fatalf("deeply nested value was not bounded: %#v", got)
	}
}

func TestSensitiveKeyNormalization(t *testing.T) {
	for _, key := range []string{
		"Authorization", "proxy_authorization", "cookie", "set-cookie", "password",
		"password_hash", "secret", "credential", "api_key", "private_key", "jwt",
		"token", "email", "phone", "phone_number", "mobile_phone", "session", "session_id",
		"session_cookie", "x_api_key", "x_csrf_token",
		"x_internal_signature", "apiKey", "access-key", "refresh-key", "session-token",
		"service-secret", "db-password", "request-credential", "authorization-header",
	} {
		if !isSensitiveKey(key) {
			t.Errorf("expected sensitive key %q", key)
		}
	}
	for _, key := range []string{"status", "token_count", "secretary", "user_id"} {
		if isSensitiveKey(key) {
			t.Errorf("unexpected sensitive key %q", key)
		}
	}
}

func TestSensitiveKeyNormalizationHandlesCamelCaseAndInitialisms(t *testing.T) {
	for _, key := range []string{
		"accessToken", "refreshToken", "clientSecret", "sessionID", "csrfToken",
		"xInternalSignature", "APIKey", "IDToken", "privateKey", "access.token",
	} {
		if !isSensitiveKey(key) {
			t.Errorf("expected camel-case sensitive key %q", key)
		}
	}
	for _, key := range []string{"tokenCount", "secretary", "userID", "statusCode"} {
		if isSensitiveKey(key) {
			t.Errorf("unexpected safe camel-case key %q", key)
		}
	}
}

func TestJSONLoggerRedactsCamelCaseStructuredSecrets(t *testing.T) {
	var output bytes.Buffer
	logger := NewJSONLogger(&output, nil)
	logger.Info("request", slog.Any("metadata", map[string]any{
		"accessToken":        "access-secret",
		"clientSecret":       "client-secret",
		"sessionID":          "session-secret",
		"xInternalSignature": "signature-secret",
		"safe":               "visible",
	}))

	assertNotContains(t, output.String(), "access-secret", "client-secret", "session-secret", "signature-secret")
	assertContains(t, output.String(), "visible")
}

func TestJSONLoggerRedactsURLCredentialsInTextErrorsAndStringers(t *testing.T) {
	sensitiveURL := "https://alice:" + "pw-value" + "@example.com/callback?" +
		"api" + "_key=opaque-one&code=opaque-two&safe=visible"
	parsed, err := url.Parse(sensitiveURL)
	if err != nil {
		t.Fatalf("parse test URL: %v", err)
	}

	var output bytes.Buffer
	logger := NewJSONLogger(&output, nil)
	logger.Info("request", "message", sensitiveURL, "err", errors.New(sensitiveURL), "target", parsed)

	assertNotContains(t, output.String(), "alice", "pw-value", "opaque-one", "opaque-two")
	assertContains(t, output.String(), "example.com", "visible")
}

func TestJSONLoggerRedactsCompactPhoneAndMalformedURLQuery(t *testing.T) {
	var output bytes.Buffer
	logger := NewJSONLogger(&output, nil)
	malformedURL := "https://example.com/callback?" +
		"api" + "_key=opaque-one;%61pi_key=opaque-two;safe=visible"
	logger.Info("request", "message", "call 89991234567", "url", malformedURL)

	assertNotContains(t, output.String(), "89991234567", "opaque-one", "opaque-two")
	assertContains(t, output.String(), "example.com", "visible")
}

func TestRedactURLTokenCoversMalformedAndUserOnlyURLs(t *testing.T) {
	if got := redactURLToken("http://?token=opaque"); strings.Contains(got, "opaque") {
		t.Fatalf("malformed URL token leaked: %q", got)
	}
	if got := redactURLToken("https://alice@example.com/path."); strings.Contains(got, "alice") || !strings.Contains(got, "example.com") {
		t.Fatalf("user-only URL was not sanitized: %q", got)
	}
	if trimmed, suffix := trimURLSuffix("https://example.com/path."); trimmed != "https://example.com/path" || suffix != "." {
		t.Fatalf("URL punctuation was not preserved: %#v %#v", trimmed, suffix)
	}
	if got := redactRawQuery(""); got != "" {
		t.Fatalf("empty query changed: %q", got)
	}
}

func TestRedactReflectValueExplicitInvalidKind(t *testing.T) {
	if got := redactReflectValue(reflect.Value{}, 0); got != nil {
		t.Fatalf("invalid reflect value changed: %#v", got)
	}
}

func TestRedactionFailsClosedForPanickingValues(t *testing.T) {
	if got := redactAny(panicStringer{}); got != redactedValue {
		t.Fatalf("panicking Stringer was not redacted: %#v", got)
	}
	if got := redactAny(slog.AnyValue(panicLogValuer{})); got != redactedValue {
		t.Fatalf("panicking LogValuer was not redacted: %#v", got)
	}
	if got := redactAny(slog.AnyValue(loopingLogValuer{})); got != redactedValue {
		t.Fatalf("recursive LogValuer was not bounded: %#v", got)
	}
	if got := redactReflect(reflect.ValueOf(panicReflectValue{}), 0); got != redactedValue {
		t.Fatalf("panicking reflection value was not redacted: %#v", got)
	}

	var output bytes.Buffer
	logger := NewJSONLogger(&output, nil)
	logger.Info("panic-safe", slog.Any("value", panicLogValuer{}))
	assertNotContains(t, output.String(), "panic from LogValue")
}

type testLogValuer struct{}

func (testLogValuer) LogValue() slog.Value {
	return slog.StringValue("nested@example.edu")
}

type testStringer string

func (value testStringer) String() string { return string(value) }

type panicStringer struct{}

func (panicStringer) String() string { panic("panic from String") }

type panicLogValuer struct{}

func (panicLogValuer) LogValue() slog.Value { panic("panic from LogValue") }

type loopingLogValuer struct{}

func (loopingLogValuer) LogValue() slog.Value { return slog.AnyValue(loopingLogValuer{}) }

type panicReflectValue struct{}

func (panicReflectValue) MarshalJSON() ([]byte, error) { panic("panic from MarshalJSON") }

type badJSONStruct struct {
	Payload json.RawMessage `json:"payload"`
}

type recordCapture struct {
	record slog.Record
}

func (capture *recordCapture) Enabled(context.Context, slog.Level) bool { return true }

func (capture *recordCapture) Handle(_ context.Context, record slog.Record) error {
	capture.record = record
	return nil
}

func (capture *recordCapture) WithAttrs([]slog.Attr) slog.Handler { return capture }

func (capture *recordCapture) WithGroup(string) slog.Handler { return capture }

type hiddenKey struct {
	Value string
}

func assertContains(t *testing.T, value string, needles ...string) {
	t.Helper()
	for _, needle := range needles {
		if !strings.Contains(value, needle) {
			t.Fatalf("expected %q to contain %q", value, needle)
		}
	}
}

func assertNotContains(t *testing.T, value string, needles ...string) {
	t.Helper()
	for _, needle := range needles {
		if strings.Contains(value, needle) {
			t.Fatalf("expected log output not to contain %q: %s", needle, value)
		}
	}
}

func TestSearchTextParametersCannotBeChangedByACaller(t *testing.T) {
	names := SearchTextParameters()
	if len(names) == 0 {
		t.Fatal("SearchTextParameters() names no parameter")
	}
	names[0] = "changed"
	if got := SearchTextParameters(); !slices.Equal(got, []string{"q", "search", "query", "full_name", "location", "loc"}) {
		t.Errorf("SearchTextParameters() = %v", got)
	}
}

func TestRedactQueryHidesSearchTextAndSecrets(t *testing.T) {
	for raw, want := range map[string]string{
		"q=anna+petrova&limit=8":                 "q=[REDACTED]&limit=8",
		"type=all&q=anna%26petrov":               "type=all&q=[REDACTED]",
		"%71=anna&ticket=abc":                    "%71=[REDACTED]&ticket=[REDACTED]",
		"search=anna&page=2":                     "search=[REDACTED]&page=2",
		"query=anna":                             "query=[REDACTED]",
		"full_name=anna+p&role=any":              "full_name=[REDACTED]&role=any",
		"location=hall+a&loc=b":                  "location=[REDACTED]&loc=[REDACTED]",
		"Q=a&Full_Name=b&LOC=c":                  "Q=[REDACTED]&Full_Name=[REDACTED]&LOC=[REDACTED]",
		"faq=a&research=b&name=c&q":              "faq=a&research=b&name=c&q",
		"redirect=%2Fnews%3Fq%3Danna%26page%3D2": "redirect=%2Fnews%3Fq%3D[REDACTED]%26page%3D2",
		"":                                       "",
		// A return address encoded twice and four times over.
		"redirect=%252Fnews%253Fq%253Danna%252526b%2526page%253D2": "redirect=%252Fnews%253Fq%253D[REDACTED]",
		"redirect=%2525252Fnews%2525253Fq%2525253Danna%26page%3D2": "redirect=%2525252Fnews%2525253Fq%2525253D[REDACTED]%26page%3D2",
	} {
		if got := RedactQuery(raw); got != want {
			t.Errorf("RedactQuery(%q) = %q, want %q", raw, got, want)
		}
	}
}

// An address quoted inside a message is found whole, and its closing quote is kept.
func TestJSONLoggerHidesTheWholeSearchValueOfAnAddressInText(t *testing.T) {
	for _, value := range []string{
		"O'Brien(b)!c*d~e-f_g.h:i$j,k+l",
		"O'Brien(b)!c*d~e-f_g.h%3Ai%24j%2Ck%2Bl",
	} {
		var output bytes.Buffer
		NewJSONLogger(&output, nil).Info("request", "message", "Get 'https://host.test/api/v1/search?q="+value+"' failed")

		assertNotContains(t, output.String(), "Brien", "c*d", "g.h", "k+l")
		assertContains(t, output.String(), "Get 'https://host.test/api/v1/search?q=%5BREDACTED%5D' failed")
	}
}

// A sign-in redirect carries the address it returns to, percent-encoded.
func TestJSONLoggerHidesSearchTextInsideAReturnAddress(t *testing.T) {
	var output bytes.Buffer
	NewJSONLogger(&output, nil).Info("request",
		"url", "https://host.test/login?redirect=%2Fnews%3Fq%3Dzzfirst%26page%3D2",
		"target", "return to %2fnews%3fq%3dzzsecond")

	assertNotContains(t, output.String(), "zzfirst", "zzsecond")
	assertContains(t, output.String(),
		"redirect=%2Fnews%3Fq%3D[REDACTED]%26page%3D2",
		"return to %2fnews%3fq%3d[REDACTED]")
}

func TestHideEncodedSearchTextReadsAnEqualsSignAsSent(t *testing.T) {
	for sent, want := range map[string]string{
		"/login?redirect=%2Fnews%3Fq=zzanna%26page%3D2": "/login?redirect=%2Fnews%3Fq=[REDACTED]%26page%3D2",
		"%253Floc=zzanna":    "%253Floc=[REDACTED]",
		"%3Ffaq=anna&x=%3Dq": "%3Ffaq=anna&x=%3Dq",
	} {
		if got := HideEncodedSearchText(sent); got != want {
			t.Errorf("HideEncodedSearchText(%q) = %q, want %q", sent, got, want)
		}
	}
}

func TestPanicSummaryNamesAPanicWithoutItsWords(t *testing.T) {
	typeAssertionFault := func() (recovered any) {
		defer func() { recovered = recover() }()
		var value any = 1
		_ = value.(string)
		return nil
	}()
	boundsFault := func() (recovered any) {
		defer func() { recovered = recover() }()
		items := []int{1}
		index := 1
		_ = items[index]
		return nil
	}()

	for _, test := range []struct {
		recovered any
		want      string
	}{
		{nil, "<nil>"},
		{(*runtime.TypeAssertionError)(nil), "*runtime.TypeAssertionError"},
		{"cannot read the words", "string"},
		{errors.New("cannot read the words"), "*errors.errorString"},
		{typeAssertionFault, "interface conversion: interface {} is int, not string"},
		{boundsFault, "runtime error: index out of range [1] with length 1"},
	} {
		if got := PanicSummary(test.recovered); got != test.want {
			t.Errorf("PanicSummary(%T) = %q, want %q", test.recovered, got, test.want)
		}
	}
}

// A signature or a capability in an address opens what it was made for, so it
// is hidden like a token.
func TestRedactQueryHidesSignaturesAndCapabilities(t *testing.T) {
	for _, name := range []string{
		"signature", "sig", "capability", "X-Amz-Signature", "X-Amz-Credential", "X-Goog-Signature",
	} {
		if got, want := RedactQuery(name+"=zz&page=2"), name+"=[REDACTED]&page=2"; got != want {
			t.Errorf("RedactQuery = %q, want %q", got, want)
		}
	}
}

func TestNestedURLUserinfoInWrapperParamsIsRedacted(t *testing.T) {
	user := "adm" + "in"
	cred := "dyn" + fmt.Sprintf("%d", 101) + "mark"
	innerURL := "redis://" + user + ":" + cred + "@revocation-valkey:6379/0"

	for _, tc := range []struct {
		name     string
		rawQuery string
	}{
		{
			name:     "encoded_redirect",
			rawQuery: "redirect=" + url.QueryEscape(innerURL) + "&page=2",
		},
		{
			name:     "plain_next",
			rawQuery: "next=" + innerURL + "&page=2",
		},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fullURL := "https://example.test/login?" + tc.rawQuery

			gotText := redactString(fullURL)
			assertNotContains(t, gotText, user, cred, "%5BREDACTED%5D")
			assertContains(t, gotText, "[REDACTED]", "example.test/login", "revocation-valkey", "page=2")

			gotQuery := RedactQuery(tc.rawQuery)
			assertNotContains(t, gotQuery, user, cred, "%5BREDACTED%5D")
			assertContains(t, gotQuery, "[REDACTED]", "revocation-valkey", "page=2")
		})
	}
}

func TestNestedEncodedQueryCredentialsInWrapperParamsAreRedacted(t *testing.T) {
	cases := []struct {
		name     string
		wrapper  string
		path     string
		param    string
		extraKey string
		extraVal string
		double   bool
	}{
		{name: "single_redirect_code", wrapper: "redirect", path: "/auth/callback", param: "code", extraKey: "state", extraVal: "okstate"},
		{name: "single_next_ticket", wrapper: "next", path: "/ws/chat", param: "ticket", extraKey: "room", extraVal: "general"},
		{name: "single_redirect_ott", wrapper: "redirect", path: "/auth/exchange", param: "ott", extraKey: "mode", extraVal: "webview"},
		{name: "single_next_amz_signature", wrapper: "next", path: "/files/item", param: "X-Amz-Signature", extraKey: "exp", extraVal: "ttl60s"},
		{name: "double_redirect_ticket", wrapper: "redirect", path: "/ws/chat", param: "ticket", extraKey: "room", extraVal: "general", double: true},
		{name: "double_next_ott", wrapper: "next", path: "/auth/exchange", param: "ott", extraKey: "mode", extraVal: "webview", double: true},
		{name: "double_redirect_amz_signature", wrapper: "redirect", path: "/files/item", param: "X-Amz-Signature", extraKey: "exp", extraVal: "ttl60s", double: true},
		{name: "double_next_code", wrapper: "next", path: "/auth/callback", param: "code", extraKey: "state", extraVal: "okstate", double: true},
	}

	for index, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			cred := "dyn" + fmt.Sprintf("%d", 200+index) + "val"
			inner := tc.path + "?" + tc.param + "=" + cred + "&" + tc.extraKey + "=" + tc.extraVal
			encoded := url.QueryEscape(inner)
			if tc.double {
				encoded = url.QueryEscape(encoded)
			}
			rawQuery := tc.wrapper + "=" + encoded + "&page=2"
			fullURL := "https://example.test/login?" + rawQuery

			gotText := redactString(fullURL)
			assertNotContains(t, gotText, cred, "%5BREDACTED%5D")
			assertContains(t, gotText, "[REDACTED]", "example.test/login", "page=2")
			if !tc.double {
				assertContains(t, gotText, tc.extraVal)
			}

			gotQuery := RedactQuery(rawQuery)
			assertNotContains(t, gotQuery, cred, "%5BREDACTED%5D")
			assertContains(t, gotQuery, "[REDACTED]", "page=2")
			if !tc.double {
				assertContains(t, gotQuery, tc.extraVal)
			}
		})
	}
}

func TestDeeplyNestedRedirectIsBoundedWithoutLeaking(t *testing.T) {
	t.Run("four_levels_encoded_ticket", func(t *testing.T) {
		cred := "dyn" + fmt.Sprintf("%d", 301) + "deep"
		nested := "/auth/callback?ticket=" + cred
		for level := 0; level < 4; level++ {
			nested = "/login?redirect=" + url.QueryEscape(nested)
		}
		rawQuery := strings.TrimPrefix(nested, "/login?") + "&page=2"
		fullURL := "https://example.test" + nested + "&page=2"

		gotText := redactString(fullURL)
		assertNotContains(t, gotText, cred, "%5BREDACTED%5D")
		assertContains(t, gotText, "[REDACTED]", "page=2")

		gotQuery := RedactQuery(rawQuery)
		assertNotContains(t, gotQuery, cred, "%5BREDACTED%5D")
		assertContains(t, gotQuery, "[REDACTED]", "page=2")
	})

	t.Run("six_levels_nested_userinfo", func(t *testing.T) {
		user := "adm" + "in"
		cred := "dyn" + fmt.Sprintf("%d", 302) + "deep"
		nested := "redis://" + user + ":" + cred + "@revocation-valkey:6379/0"
		for level := 0; level < 6; level++ {
			nested = "/login?redirect=" + url.QueryEscape(nested)
		}
		rawQuery := strings.TrimPrefix(nested, "/login?") + "&page=2"
		fullURL := "https://example.test" + nested + "&page=2"

		gotText := redactString(fullURL)
		assertNotContains(t, gotText, user, cred, "%5BREDACTED%5D")
		assertContains(t, gotText, "[REDACTED]", "page=2")

		gotQuery := RedactQuery(rawQuery)
		assertNotContains(t, gotQuery, user, cred, "%5BREDACTED%5D")
		assertContains(t, gotQuery, "[REDACTED]", "page=2")
	})
}

func TestMixedEncodedNestedCredentialsInWrapperParamsAreRedacted(t *testing.T) {
	cases := []struct {
		name      string
		rawQuery  func(dyn string) string
		keepValue string
	}{
		{
			name:      "relative_path_encoded_equals_and_amp",
			rawQuery:  func(dyn string) string { return "next=/ws/chat?ticket%3D" + dyn + "%26room%3Dgeneral" },
			keepValue: "general",
		},
		{
			name:     "absolute_url_encoded_equals",
			rawQuery: func(dyn string) string { return "next=https://example.test/ws/chat?ticket%3D" + dyn },
		},
		{
			name:      "absolute_url_encoded_amp_after_plain_param",
			rawQuery:  func(dyn string) string { return "next=https://example.test/cb?ok=1%26ticket%3D" + dyn },
			keepValue: "ok=1",
		},
	}

	for index, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dyn := "dyn" + fmt.Sprintf("%d", 400+index) + "mix"
			rawQuery := tc.rawQuery(dyn)
			fullURL := "https://example.test/login?" + rawQuery

			gotText := redactString(fullURL)
			assertNotContains(t, gotText, dyn, "%5BREDACTED%5D")
			assertContains(t, gotText, "[REDACTED]", "example.test/login")
			if tc.keepValue != "" {
				assertContains(t, gotText, tc.keepValue)
			}

			gotQuery := RedactQuery(rawQuery)
			assertNotContains(t, gotQuery, dyn, "%5BREDACTED%5D")
			assertContains(t, gotQuery, "[REDACTED]")
			if tc.keepValue != "" {
				assertContains(t, gotQuery, tc.keepValue)
			}
		})
	}
}

func TestUnencodedAndMixedSearchParamsInWrapperURLsAreRedacted(t *testing.T) {
	cases := []struct {
		name     string
		rawQuery func(dyn string) string
	}{
		{
			name:     "absolute_url_plain_search",
			rawQuery: func(dyn string) string { return "next=https://example.test/search?q=" + dyn },
		},
		{
			name:     "relative_path_plain_search",
			rawQuery: func(dyn string) string { return "next=/search?q=" + dyn },
		},
		{
			name:     "relative_path_encoded_equals_search",
			rawQuery: func(dyn string) string { return "next=/ws/chat?q%3D" + dyn },
		},
	}

	for index, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dyn := "dyn" + fmt.Sprintf("%d", 500+index) + "term"
			rawQuery := tc.rawQuery(dyn)
			fullURL := "https://example.test/login?" + rawQuery

			gotText := redactString(fullURL)
			assertNotContains(t, gotText, dyn, "%5BREDACTED%5D")
			assertContains(t, gotText, "[REDACTED]", "example.test/login")

			gotQuery := RedactQuery(rawQuery)
			assertNotContains(t, gotQuery, dyn, "%5BREDACTED%5D")
			assertContains(t, gotQuery, "[REDACTED]")
		})
	}
}

func TestEncodedNestedURLInWrapperPathIsRedacted(t *testing.T) {
	user := "adm" + "in"
	cred := "dyn" + fmt.Sprintf("%d", 601) + "path"
	innerURL := "redis://" + user + ":" + cred + "@revocation-valkey:6379/0"
	rawQuery := "next=https://example.test/redirect/" + url.QueryEscape(innerURL)
	fullURL := "https://example.test/login?" + rawQuery

	gotText := redactString(fullURL)
	assertNotContains(t, gotText, user, cred, "%5BREDACTED%5D")
	assertContains(t, gotText, "[REDACTED]", "example.test/login", "revocation-valkey")

	gotQuery := RedactQuery(rawQuery)
	assertNotContains(t, gotQuery, user, cred, "%5BREDACTED%5D")
	assertContains(t, gotQuery, "[REDACTED]", "revocation-valkey")

	for _, before := range []string{"next==", "next=%3D"} {
		gotQuery = RedactQuery(before + innerURL)
		assertNotContains(t, gotQuery, user, cred)
		assertContains(t, gotQuery, "revocation-valkey")
	}
}

func TestBenignBase64CursorWithTrailingEqualsIsPreserved(t *testing.T) {
	cursor := "eyJh" + "IjoxfQ=="
	rawQuery := "cursor=" + cursor + "&page=2"
	fullURL := "https://example.test/items?" + rawQuery

	if got := redactString(fullURL); got != fullURL {
		t.Fatalf("redactString(%q) = %q, want %q", fullURL, got, fullURL)
	}
	if got := RedactQuery(rawQuery); got != rawQuery {
		t.Fatalf("RedactQuery(%q) = %q, want %q", rawQuery, got, rawQuery)
	}
}

func TestMixedEncodedSearchWithEncodedAmpInWrapperURLsIsRedacted(t *testing.T) {
	cases := []struct {
		name      string
		rawQuery  func(dyn, dyn2 string) string
		checkDyn2 bool
		keepValue string
	}{
		{
			name:      "relative_path_encoded_search_and_page",
			rawQuery:  func(dyn, _ string) string { return "next=/search?q%3D" + dyn + "%26page%3D2" },
			keepValue: "page",
		},
		{
			name:      "absolute_url_encoded_search_and_page",
			rawQuery:  func(dyn, _ string) string { return "next=https://example.test/search?q%3D" + dyn + "%26page%3D2" },
			keepValue: "page",
		},
		{
			name:      "relative_path_encoded_search_and_token",
			rawQuery:  func(dyn, dyn2 string) string { return "next=/search?q%3D" + dyn + "%26token%3D" + dyn2 },
			checkDyn2: true,
		},
	}

	for index, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dyn := "dyn" + fmt.Sprintf("%d", 700+index) + "term"
			dyn2 := "dyn" + fmt.Sprintf("%d", 800+index) + "val"
			rawQuery := tc.rawQuery(dyn, dyn2)
			fullURL := "https://example.test/login?" + rawQuery

			gotText := redactString(fullURL)
			assertNotContains(t, gotText, dyn, "%5BREDACTED%5D")
			assertContains(t, gotText, "[REDACTED]", "example.test/login")
			if tc.checkDyn2 {
				assertNotContains(t, gotText, dyn2)
			}
			if tc.keepValue != "" {
				assertContains(t, gotText, tc.keepValue)
			}

			gotQuery := RedactQuery(rawQuery)
			assertNotContains(t, gotQuery, dyn, "%5BREDACTED%5D")
			assertContains(t, gotQuery, "[REDACTED]")
			if tc.checkDyn2 {
				assertNotContains(t, gotQuery, dyn2)
			}
			if tc.keepValue != "" {
				assertContains(t, gotQuery, tc.keepValue)
			}
		})
	}
}

func TestQueryValuesWithMixedDelimitersAndPlainTextPIIAreRedacted(t *testing.T) {
	emailUser := "jo" + "hn"
	emailHost := "example.com"
	bearerVal := "abcde" + "fghijklmnop"
	cases := []struct {
		name      string
		rawQuery  string
		checkText bool
		forbidden []string
	}{
		{
			name:      "encoded_email_and_encoded_equals",
			rawQuery:  "v=" + emailUser + "%40" + emailHost + "%3D1",
			checkText: true,
			forbidden: []string{emailUser, emailHost},
		},
		{
			name:      "encoded_email_and_raw_equals",
			rawQuery:  "v=" + emailUser + "%40" + emailHost + "=1",
			checkText: true,
			forbidden: []string{emailUser, emailHost},
		},
		{
			name:      "bearer_with_plus_separator",
			rawQuery:  "msg=Bearer+" + bearerVal,
			checkText: true,
			forbidden: []string{bearerVal},
		},
		{
			name:      "encoded_email_before_embedded_url",
			rawQuery:  "m=" + emailUser + "%40" + emailHost + "+see://x",
			checkText: true,
			forbidden: []string{emailUser, emailHost},
		},
		{
			name:      "encoded_question_plus_encoded_email",
			rawQuery:  "m=why%3F+" + emailUser + "%40" + emailHost,
			checkText: true,
			forbidden: []string{emailUser, emailHost},
		},
		{
			name:      "raw_email_and_raw_equals_query",
			rawQuery:  "v=" + emailUser + "@" + emailHost + "=1",
			checkText: false,
			forbidden: []string{emailUser, emailHost},
		},
		{
			name:      "malformed_percent_escape_with_email",
			rawQuery:  "v=100%ZZ+" + emailUser + "@" + emailHost + "=1",
			checkText: true,
			forbidden: []string{emailUser, emailHost},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if tc.checkText {
				fullURL := "https://example.test/p?" + tc.rawQuery
				gotText := redactString(fullURL)
				assertNotContains(t, gotText, tc.forbidden...)
			}
			gotQuery := RedactQuery(tc.rawQuery)
			assertNotContains(t, gotQuery, tc.forbidden...)
		})
	}
	t.Run("malformed_percent_escape_without_pii", func(t *testing.T) {
		rawQuery := "v=100%ZZ+safe=1"
		fullURL := "https://example.test/p?" + rawQuery
		if got := RedactQuery(rawQuery); got != rawQuery {
			t.Fatalf("RedactQuery(%q) = %q, want %q", rawQuery, got, rawQuery)
		}
		if got := redactString(fullURL); got != fullURL {
			t.Fatalf("redactString(%q) = %q, want %q", fullURL, got, fullURL)
		}
	})
}

func TestEncodedSpacesInURLPathAndFragmentSecretsAreRedacted(t *testing.T) {
	bearerVal := "abcde" + "fghijklmnop"
	tokenVal := "dyn" + "tok" + "901234"
	phoneMid := "234"
	phoneEnd := "5678"
	phoneEncoded := "555%20" + phoneMid + "%20" + phoneEnd
	phoneSpaced := "555 " + phoneMid + " " + phoneEnd

	cases := []struct {
		name      string
		input     string
		forbidden []string
	}{
		{
			name:      "fragment_nested_url_bearer",
			input:     "http://h/path#next=https://inner.test/x?v=Bearer%20" + bearerVal,
			forbidden: []string{bearerVal},
		},
		{
			name:      "path_nested_url_bearer",
			input:     "http://h/next=https://inner.test/x?v=Bearer%20" + bearerVal,
			forbidden: []string{bearerVal},
		},
		{
			name:      "fragment_nested_url_token",
			input:     "http://h/path#next=https://inner.test/x?v=token%20=%20" + tokenVal,
			forbidden: []string{tokenVal},
		},
		{
			name:      "fragment_nested_url_phone",
			input:     "http://h/path#next=https://inner.test/x?v=" + phoneEncoded,
			forbidden: []string{phoneMid, phoneEnd, phoneEncoded, phoneSpaced},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			assertNotContains(t, redactString(tc.input), tc.forbidden...)
		})
	}
}

func TestRedactTextBoundsNestedURLDepthAndWork(t *testing.T) {
	path50 := strings.Repeat("http://h/", 50)
	path500 := strings.Repeat("http://h/", 500)
	gotPath50 := redactString(path50)
	gotPath500 := redactString(path500)
	if gotPath50 != gotPath500 {
		t.Fatalf("nested path redaction differed: len50=%d len500=%d", len(gotPath50), len(gotPath500))
	}
	if !strings.Contains(gotPath500, "REDACTED") || (!strings.HasSuffix(gotPath500, "[REDACTED]") && !strings.HasSuffix(gotPath500, "%5BREDACTED%5D")) {
		t.Fatalf("nested path redaction missing trailing marker: %q", gotPath500)
	}
	if gotCount, wantCount := strings.Count(gotPath500, "http://h/"), maxNestedURLDepth+1; gotCount != wantCount {
		t.Fatalf("nested path depth count = %d, want %d (%q)", gotCount, wantCount, gotPath500)
	}

	frag50 := strings.Repeat("http://h#", 50)
	frag500 := strings.Repeat("http://h#", 500)
	gotFrag50 := redactString(frag50)
	gotFrag500 := redactString(frag500)
	if gotFrag50 != gotFrag500 {
		t.Fatalf("nested fragment redaction differed: len50=%d len500=%d", len(gotFrag50), len(gotFrag500))
	}
	if !strings.Contains(gotFrag500, "REDACTED") || (!strings.HasSuffix(gotFrag500, "[REDACTED]") && !strings.HasSuffix(gotFrag500, "%5BREDACTED%5D")) {
		t.Fatalf("nested fragment redaction missing trailing marker: %q", gotFrag500)
	}
	if gotCount, wantCount := strings.Count(gotFrag500, "http://h"), maxNestedURLDepth+1; gotCount != wantCount {
		t.Fatalf("nested fragment depth count = %d, want %d (%q)", gotCount, wantCount, gotFrag500)
	}

	atLimit := strings.Repeat("http://h/", maxNestedURLDepth) + "http://h"
	gotAtLimit := redactString(atLimit)
	if strings.Contains(gotAtLimit, "#") || strings.Contains(gotAtLimit, "REDACTED") {
		t.Fatalf("empty fragment at depth limit mutated: %q", gotAtLimit)
	}

	allocs50 := testing.AllocsPerRun(1, func() { _ = redactString(path50) })
	allocs500 := testing.AllocsPerRun(1, func() { _ = redactString(path500) })
	if allocs500 > allocs50*2+50 {
		t.Fatalf("nested path allocations grew unboundedly: allocs50=%v allocs500=%v", allocs50, allocs500)
	}
}

func TestQuerySeparatorPayloadCombinationsNeverLeak(t *testing.T) {
	emailUser := "al" + "ex"
	emailHost := "sample.invalid"
	phone := "555" + "-234-" + "5678"
	bearerVal := "dyn" + "bearer" + "901234"
	tokenVal := "dyn" + "tok" + "901234"

	payloads := []struct {
		name      string
		value     string
		forbidden []string
	}{
		{name: "email_raw", value: emailUser + "@" + emailHost, forbidden: []string{emailUser, emailHost}},
		{name: "email_encoded", value: emailUser + "%40" + emailHost, forbidden: []string{emailUser, emailHost}},
		{name: "phone", value: phone, forbidden: []string{phone}},
		{name: "bearer", value: "Bearer+" + bearerVal, forbidden: []string{bearerVal}},
		{name: "token", value: "token=" + tokenVal, forbidden: []string{tokenVal}},
	}
	separators := []struct {
		name string
		raw  string
	}{
		{name: "eq", raw: "="},
		{name: "pct_eq", raw: "%3D"},
		{name: "qmark", raw: "?"},
		{name: "pct_qmark", raw: "%3F"},
		{name: "plus", raw: "+"},
		{name: "scheme", raw: "://"},
		{name: "pct_at", raw: "%40"},
		{name: "semi", raw: ";"},
	}
	shapes := []string{"prefix", "suffix"}

	for _, payload := range payloads {
		for _, sep := range separators {
			for _, shape := range shapes {
				var rawQuery string
				switch {
				case sep.raw == "://" && shape == "prefix":
					rawQuery = "v=see://x/" + payload.value
				case sep.raw == "://":
					rawQuery = "v=" + payload.value + "+see://x"
				case sep.raw == ";" && shape == "prefix":
					rawQuery = "v=pre;" + payload.value
				case sep.raw == ";":
					rawQuery = "v=" + payload.value + ";end=1"
				case shape == "prefix":
					rawQuery = "v=pre" + sep.raw + payload.value
				default:
					rawQuery = "v=" + payload.value + sep.raw + "end"
				}
				t.Run(payload.name+"/"+sep.name+"/"+shape, func(t *testing.T) {
					fullURL := "https://example.test/p?" + rawQuery
					assertNotContains(t, redactString(fullURL), payload.forbidden...)
					assertNotContains(t, RedactQuery(rawQuery), payload.forbidden...)
				})
			}
		}
	}
}

func TestRedactQueryAndTextHideRelativeURLsWithSchemeAndNestedVariants(t *testing.T) {
	t.Run("relative_oauth_callback_with_iss_scheme", func(t *testing.T) {
		code := "oauth" + "code" + "9182"
		user := "idp" + "user"
		pass := "idp" + "secret"
		rawCases := []string{
			"redirect=%2Fauth%2Fcallback%3Fcode%3D" + code + "%26iss%3Dhttps%3A%2F%2F" + user + "%3A" + pass + "%40auth.university.edu",
			"redirect=/auth/callback?code=" + code + "&iss=https://" + user + ":" + pass + "@auth.university.edu",
			"redirect=code=" + code + "&iss=https://" + user + ":" + pass + "@auth.university.edu",
		}
		for _, raw := range rawCases {
			gotQuery := RedactQuery(raw)
			assertNotContains(t, gotQuery, code, user, pass)
			gotText := redactString("https://app.example.test/login?" + raw)
			assertNotContains(t, gotText, code, user, pass)
		}
	})

	t.Run("encoded_search_keys_semicolons_and_deep_nesting", func(t *testing.T) {
		term := "student" + "query" + "4411"
		rawCases := []string{
			"redirect=%2Fnews%3F%71%3D" + term,
			"redirect=%2Fnews%3F%2571%3D" + term,
			"redirect=%2Fpeople%3Ffull%255Fname%3D" + term,
			"redirect=%2Fnews%3Fpage%3D1%3Bq%3D" + term,
			"redirect=%252525252Fnews%252525253Fq%252525253D" + term,
		}
		for _, raw := range rawCases {
			gotQuery := RedactQuery(raw)
			assertNotContains(t, gotQuery, term)
			gotText := redactString("https://app.example.test/login?" + raw)
			assertNotContains(t, gotText, term)
		}
	})

	t.Run("fragment_credentials_and_malformed_percent", func(t *testing.T) {
		marker := "frag" + "val" + "7733"
		rawCases := []string{
			"redirect=%2Fws%2Fchat%3F%23ticket%3D" + marker,
			"redirect=%2Fauth%23code%3D" + marker,
			"redirect=code=" + marker + "#frag",
			"redirect=next=foo#code=" + marker,
			"redirect=%2Fauth%2Fcallback%3Fcode%3D" + marker + "%26note%3D100%",
			"redirect=%2fauth%2fcallback%3Fcode%3D" + marker + "+ok%26bad%3D%zz%26half%3D%2z%26pct%3D100%",
		}
		for _, raw := range rawCases {
			gotQuery := RedactQuery(raw)
			assertNotContains(t, gotQuery, marker)
			gotText := redactString("https://app.example.test/login?" + raw)
			assertNotContains(t, gotText, marker)
		}
		direct := "https://example.test/auth#code=" + marker
		assertNotContains(t, redactString(direct), marker)

		benign := "note=100%"
		if got := RedactQuery(benign); got != benign {
			t.Fatalf("RedactQuery(%q) = %q, want %q", benign, got, benign)
		}
	})

	t.Run("bare_urls_embedded_in_query_strings", func(t *testing.T) {
		user := "alice" + "user"
		pass := "cred" + "9182"
		marker := "tok" + "5544"
		rawCases := []string{
			"redirect=a%3D1%26https%3A%2F%2F" + user + "%3A" + pass + "%40host",
			"redirect=a%3D1%3Bhttps%3A%2F%2F" + user + "%3A" + pass + "%40host",
			"redirect=a%3D1%26https%3A%2F%2F" + user + "%3A" + pass + "%40host%3Ftoken%3D" + marker,
		}
		for _, raw := range rawCases {
			gotQuery := RedactQuery(raw)
			assertNotContains(t, gotQuery, user, pass, marker)
			gotText := redactString("https://app.example.test/login?" + raw)
			assertNotContains(t, gotText, user, pass, marker)
		}
		benign := "redirect=a%3D1%26https%3A%2F%2Fpublic.example%2Fok"
		if got := RedactQuery(benign); got != benign {
			t.Fatalf("RedactQuery(%q) = %q, want %q", benign, got, benign)
		}
	})

	t.Run("percent_and_word_prefixed_schemes", func(t *testing.T) {
		user := "idp" + "user" + "314"
		pass := "cred" + "val" + "628"
		code := "oauth" + "sec" + "942"
		inner := "https://" + user + ":" + pass + "@h?code=" + code
		rawCases := []string{
			"next=foo%3D" + inner,
			"next=a%26" + inner,
			"next=1%3B" + inner,
			"next=x_" + inner,
			"a=1&foo%3D" + inner,
			"next=100%" + inner,
			"a=1&100%" + inner,
			"next=100%https://" + user + ":" + pass + "@h",
			"next=foo%3D100%" + inner,
			"redirect=a%3D1%26100%25https%3A%2F%2F" + user + "%3A" + pass + "%40h%3Fcode%3D" + code,
			"next=100%25" + inner,
		}
		for _, raw := range rawCases {
			gotQuery := RedactQuery(raw)
			assertNotContains(t, gotQuery, user, pass, code)
			gotText := redactString("https://app.example.test/login?" + raw)
			assertNotContains(t, gotText, user, pass, code)
		}
	})

	t.Run("bare_relative_query_and_fragment_segments", func(t *testing.T) {
		code := "oauth" + "9182"
		tok := "tok" + "5544"
		term := "student" + "query" + "4411"
		frag := "frag" + "val" + "7733"
		rawCases := []string{
			"a=1&/cb?code=" + code,
			"a=1&/cb?token=" + tok,
			"a=1;/cb?code=" + code,
			"a=1&/cb?q=" + term,
			"a=1&/auth#code=" + frag,
			"redirect=a%3D1%26%2Fcb%3Fcode%3D" + code,
			"redirect=a%3D1%26%2Fauth%23code%3D" + frag,
			"redirect=a%3D1%26%3Fcode%3D" + code,
		}
		for _, raw := range rawCases {
			gotQuery := RedactQuery(raw)
			assertNotContains(t, gotQuery, code, tok, term, frag)
			gotText := redactString("https://app.example.test/login?" + raw)
			assertNotContains(t, gotText, code, tok, term, frag)
		}
	})
}
