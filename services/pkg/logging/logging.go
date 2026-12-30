// Package logging provides the JSON slog handler shared by the Go services.
//
// The handler is deliberately placed at the service boundary: every record is
// sanitized before it reaches a concrete output handler, including attributes
// attached with Logger.With and values nested in groups or maps. This keeps
// redaction independent from individual call sites and prevents a new service
// from accidentally emitting credentials or personal data to Loki.
package logging

import (
	"context"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"net/url"
	"reflect"
	"regexp"
	"runtime"
	"slices"
	"strings"
)

const (
	redactedValue = "[REDACTED]"

	// Keep the marker stable so dashboards and security scanners can identify
	// intentional redaction without depending on a particular field name.
	redactedEmail = "[REDACTED_EMAIL]"
	redactedPhone = "[REDACTED_PHONE]"
	textMask      = "[REDACTED_BEARER]"
	valueMask     = "[REDACTED_TOKEN]"
)

var (
	// These expressions intentionally match only values, never log keys. The
	// key-aware pass below handles credentials that do not have a recognizable
	// textual format (for example opaque session tokens).
	emailPattern = regexp.MustCompile(`(?i)\b[[:alnum:]][[:alnum:]._%+\-']*@[[:alnum:]][[:alnum:]\-]*(?:\.[[:alnum:]][[:alnum:]\-]*)+\b`)
	// Require an explicit country/area marker or three conventional groups so
	// timestamps and ordinary numeric identifiers are not mistaken for phones.
	phonePattern              = regexp.MustCompile(`(?:\+\d{1,3}[\s.-]?(?:\(\d{2,4}\)|\d{2,4})[\s.-]?(?:\d{2,4}[\s.-]?){1,3}\d{2,4}|\(\d{2,4}\)[\s.-]?(?:\d{2,4}[\s.-]?){2,3}\d{2,4}|\b\d{3}[-.\s]\d{3}[-.\s]\d{4}\b|\b(?:\d[\s.-]?){9,14}\d\b)`)
	bearerPattern             = regexp.MustCompile(`(?i)\bBearer\s+[A-Za-z0-9._~+/=-]+`)
	tokenPattern              = regexp.MustCompile(`(?i)\b(?:access[_-]?|refresh[_-]?|id[_-]?|mfa[_-]?|csrf[_-]?)?token\s*[:=]\s*[^\s,;]+`)
	camelBoundaryPattern      = regexp.MustCompile(`([a-z0-9])([A-Z])`)
	initialismBoundaryPattern = regexp.MustCompile(`([A-Z]+)([A-Z][a-z])`)
	embeddedURLPattern        = regexp.MustCompile(`(?i)\b[a-z][a-z0-9+.-]*://[^\s<>"]+`)
)

// PanicSummary names a recovered panic without its words, which can quote a
// request: a header, a search text, an object key. The messages of the Go
// runtime hold only numbers and type names, so those are kept.
func PanicSummary(recovered any) string {
	if fault, ok := recovered.(runtime.Error); ok {
		if value := reflect.ValueOf(fault); value.Kind() != reflect.Pointer || !value.IsNil() {
			return fault.Error()
		}
	}
	return fmt.Sprintf("%T", recovered)
}

// NewJSONHandler returns a JSON slog handler with timestamp normalization and
// recursive PII/credential redaction. The supplied options are copied, so the
// caller's options are never mutated. A caller-provided ReplaceAttr is still
// honored before the final redaction pass.
func NewJSONHandler(writer io.Writer, options *slog.HandlerOptions) slog.Handler {
	var opts slog.HandlerOptions
	if options != nil {
		opts = *options
	} else {
		opts.Level = slog.LevelInfo
	}

	callerReplace := opts.ReplaceAttr
	opts.ReplaceAttr = func(groups []string, attr slog.Attr) slog.Attr {
		if callerReplace != nil {
			attr = callerReplace(groups, attr)
		}
		if attr.Key == slog.TimeKey && attr.Value.Kind() == slog.KindTime {
			// Keep the value typed as time.Time so the downstream JSON handler
			// formats it safely; converting to a string first would make the
			// phone scrubber mistake RFC3339 date fragments for phone numbers.
			attr.Value = slog.TimeValue(attr.Value.Time().UTC())
		}
		return redactAttr(groups, attr)
	}

	return &redactingHandler{next: slog.NewJSONHandler(writer, &opts)}
}

// NewJSONLogger constructs a slog logger backed by NewJSONHandler.
func NewJSONLogger(writer io.Writer, options *slog.HandlerOptions) *slog.Logger {
	return slog.New(NewJSONHandler(writer, options))
}

// redactingHandler sanitizes records before delegating to the standard JSON
// handler. ReplaceAttr alone cannot inspect nested values held in slog.Any,
// hence the record-level pass in Handle.
type redactingHandler struct {
	next slog.Handler
}

func (h *redactingHandler) Enabled(ctx context.Context, level slog.Level) bool {
	return h.next.Enabled(ctx, level)
}

func (h *redactingHandler) Handle(ctx context.Context, record slog.Record) error {
	sanitized := slog.NewRecord(record.Time, record.Level, redactString(record.Message), record.PC)
	record.Attrs(func(attr slog.Attr) bool {
		sanitized.AddAttrs(redactAttr(nil, attr))
		return true
	})
	return h.next.Handle(ctx, sanitized)
}

func (h *redactingHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	sanitized := make([]slog.Attr, 0, len(attrs))
	for _, attr := range attrs {
		sanitized = append(sanitized, redactAttr(nil, attr))
	}
	return &redactingHandler{next: h.next.WithAttrs(sanitized)}
}

func (h *redactingHandler) WithGroup(name string) slog.Handler {
	return &redactingHandler{next: h.next.WithGroup(name)}
}

func redactAttr(groups []string, attr slog.Attr) slog.Attr {
	if isSensitiveKey(attr.Key) {
		return slog.String(attr.Key, redactedValue)
	}

	value := resolveSlogValue(attr.Value)
	switch value.Kind() {
	case slog.KindString:
		return slog.String(attr.Key, redactString(value.String()))
	case slog.KindGroup:
		children := value.Group()
		if len(children) == 0 {
			return slog.Attr{Key: attr.Key, Value: slog.GroupValue()}
		}
		redacted := make([]slog.Attr, 0, len(children))
		for _, child := range children {
			redacted = append(redacted, redactAttr(appendGroup(groups, attr.Key), child))
		}
		return slog.Attr{Key: attr.Key, Value: slog.GroupValue(redacted...)}
	case slog.KindAny:
		return slog.Any(attr.Key, redactAny(value.Any()))
	case slog.KindBool, slog.KindDuration, slog.KindFloat64, slog.KindInt64,
		slog.KindTime, slog.KindUint64, slog.KindLogValuer:
		// Primitive values require no transformation and use the common return
		// below. Keeping this case explicit satisfies exhaustive enum checking.
	}
	return slog.Attr{Key: attr.Key, Value: value}
}

func appendGroup(groups []string, group string) []string {
	if group == "" {
		return groups
	}
	// Do not compute len(groups)+1 as an allocation hint: a caller-controlled
	// group path could make that addition wrap on an integer boundary before
	// the standard library has a chance to fail safely.  Let append perform its
	// checked growth instead.
	result := append([]string(nil), groups...)
	return append(result, group)
}

func isSensitiveKey(key string) bool {
	normalized := normalizeKey(key)
	compact := strings.ReplaceAll(normalized, "-", "")

	switch normalized {
	case "authorization", "proxy-authorization", "cookie", "set-cookie",
		"password", "password-hash", "secret", "credential", "api-key",
		"private-key", "jwt", "token", "email", "phone", "phone-number",
		"mobile-phone", "session", "session-id", "session-cookie", "x-api-key",
		"x-csrf-token", "x-internal-signature":
		return true
	}
	if compact == "apikey" || compact == "accesskey" || compact == "refreshkey" {
		return true
	}
	for _, suffix := range []string{"-token", "-secret", "-password", "-credential", "-api-key"} {
		if strings.HasSuffix(normalized, suffix) {
			return true
		}
	}
	return strings.Contains(normalized, "authorization")
}

func normalizeKey(key string) string {
	normalized := strings.TrimSpace(key)
	// Split initialisms before ordinary camel-case boundaries: APIKey becomes
	// API-Key, while sessionID becomes session-ID in the second pass.
	normalized = initialismBoundaryPattern.ReplaceAllString(normalized, `${1}-${2}`)
	normalized = camelBoundaryPattern.ReplaceAllString(normalized, `${1}-${2}`)
	normalized = strings.Map(func(r rune) rune {
		switch r {
		case '_', '.', '/', '\\', ':':
			return '-'
		default:
			return r
		}
	}, normalized)
	normalized = strings.ToLower(normalized)
	normalized = strings.Join(strings.Fields(normalized), "-")
	return normalized
}

// encodedSearchParameter finds a search parameter of an address encoded into
// another one, as a sign-in redirect carries the page it returns to. The value
// ends at that address's own separator, "%26" or "%23". An address may be
// encoded again on its way (up to four times here); the value then runs to a
// separator encoded once or not at all, so that nothing typed is left over. The
// "=" after the name may have stayed as it is.
var encodedSearchParameter = regexp.MustCompile(
	`(?i)(%(?:25){0,3}(?:3F|26)(?:` + strings.Join(searchTextParameters, "|") + `)(?:%(?:25){0,3}3D|=))(?:[^&#%\s"]|%[^2&#\s"]|%2[^36&#\s"])*`,
)

// HideEncodedSearchText hides the typed words of an address encoded into another.
func HideEncodedSearchText(value string) string {
	return encodedSearchParameter.ReplaceAllString(value, "${1}"+redactedValue)
}

func redactString(value string) string {
	// Last, because re-serialising an address above encodes its return address.
	return HideEncodedSearchText(redactText(value))
}

const maxNestedURLDepth = 8

func redactText(value string) string {
	redacted, _ := redactTextDepth(value, 0)
	return redacted
}

func redactTextDepth(value string, depth int) (string, bool) {
	if value == "" {
		return "", false
	}
	if depth > maxNestedURLDepth {
		return redactedValue, true
	}
	matches := embeddedURLPattern.FindAllStringIndex(value, -1)
	if len(matches) == 0 {
		redacted := redactPlainText(value)
		return redacted, redacted != value
	}

	var redacted strings.Builder
	redacted.Grow(len(value))
	previous := 0
	for _, match := range matches {
		redacted.WriteString(redactPlainText(value[previous:match[0]]))
		token, _ := redactURLTokenDepth(value[match[0]:match[1]], depth)
		redacted.WriteString(token)
		previous = match[1]
	}
	redacted.WriteString(redactPlainText(value[previous:]))
	result := redacted.String()
	return result, result != value
}

func redactPlainText(value string) string {
	value = emailPattern.ReplaceAllString(value, redactedEmail)
	value = phonePattern.ReplaceAllString(value, redactedPhone)
	value = bearerPattern.ReplaceAllString(value, textMask)
	return tokenPattern.ReplaceAllString(value, valueMask)
}

func redactURLToken(token string) string {
	redacted, _ := redactURLTokenDepth(token, 0)
	return redacted
}

func redactURLTokenDepth(token string, depth int) (string, bool) {
	trimmed, suffix := trimURLSuffix(token)
	parsed, err := url.Parse(trimmed)
	if err != nil {
		// Parsing failure makes userinfo/query boundaries untrustworthy. Plain
		// text patterns cannot recognize arbitrary opaque URL credentials.
		// Redact only this URL-shaped token, retaining surrounding diagnostics.
		return redactedValue + suffix, true
	}

	changed := false
	if parsed.User != nil {
		changed = true
		_, hasPassword := parsed.User.Password()
		if hasPassword {
			parsed.User = url.UserPassword(redactedValue, redactedValue)
		} else {
			parsed.User = url.User(redactedValue)
		}
	}

	var rawQuery string
	var queryChanged bool
	if _, queryErr := url.ParseQuery(parsed.RawQuery); queryErr == nil {
		rawQuery, queryChanged = redactRawQueryCore(parsed.RawQuery, depth, depth == 0)
	} else {
		rawQuery, queryChanged = redactRawQueryCore(parsed.RawQuery, depth, false)
	}
	if queryChanged {
		changed = true
		parsed.RawQuery = rawQuery
	}

	// Sanitize user-controlled path and fragment components independently.
	// Running the email scrubber over the complete serialized URL would treat
	// the `user@host` delimiter as an email and erase the host from otherwise
	// useful diagnostics.
	path, _ := redactTextDepth(parsed.Path, depth+1)
	path = redactPlainTextPreservingRedacted(path)
	fragment, _ := redactQueryValue(parsed.Fragment, depth)
	fragment = redactPlainTextPreservingRedacted(fragment)
	changed = changed || path != parsed.Path || fragment != parsed.Fragment
	if !changed {
		return token, false
	}
	parsed.Path = path
	parsed.RawPath = ""
	parsed.Fragment = fragment
	parsed.RawFragment = ""
	result := parsed.String() + suffix
	if depth > 0 {
		return restoreLiteralRedacted(result), true
	}
	return result, true
}

func trimURLSuffix(value string) (string, string) {
	end := len(value)
	bracketBalance := strings.Count(value, "[") - strings.Count(value, "]")
	// An apostrophe stays part of an address (clients send it as it is), except
	// at the very end, where it closes a quoted one.
	for end > 0 && strings.ContainsRune(".,;:!?)]}'", rune(value[end-1])) {
		// A balanced closing bracket belongs to an IPv6 authority (or a
		// literal path), not surrounding prose punctuation.
		if value[end-1] == ']' {
			if bracketBalance >= 0 {
				break
			}
			bracketBalance++
		}
		end--
	}
	return value[:end], value[end:]
}

// RedactQuery hides the values of sensitive parameters, the typed search words
// among them, in a raw query string that leaves the process outside the logger.
func RedactQuery(raw string) string {
	return redactRawQuery(raw)
}

func redactRawQuery(raw string) string {
	redacted, _ := redactRawQueryCore(raw, 0, false)
	return HideEncodedSearchText(redacted)
}

func redactRawQueryCore(raw string, depth int, encodeTopLevel bool) (string, bool) {
	if raw == "" {
		return raw, false
	}
	var redacted strings.Builder
	redacted.Grow(len(raw))
	changed := false
	for index := 0; index < len(raw); {
		end := index
		for end < len(raw) && raw[end] != '&' && raw[end] != ';' {
			end++
		}
		sanitized, partChanged := redactQueryPart(raw[index:end], depth, encodeTopLevel)
		redacted.WriteString(sanitized)
		changed = changed || partChanged
		if end < len(raw) {
			redacted.WriteByte(raw[end])
		}
		index = end + 1
	}
	return redacted.String(), changed
}

func redactQueryPart(part string, depth int, encodeTopLevel bool) (string, bool) {
	key, value, hasValue := strings.Cut(part, "=")
	if !hasValue || isEmbeddedURLSegment(part) {
		return redactQueryValue(part, depth)
	}
	if sensitive, _ := classifyQueryKey(key); !sensitive {
		sanitized, changed := redactQueryValue(value, depth)
		return key + "=" + sanitized, changed
	}
	if depth > 0 && value == redactedValue {
		return part, false
	}
	if encodeTopLevel {
		return key + "=" + url.QueryEscape(redactedValue), true
	}
	return key + "=" + redactedValue, true
}

func hasDirectSchemePrefix(value string) (int, bool) {
	if schemeIdx := strings.Index(value, "://"); schemeIdx > 0 && !strings.ContainsAny(value[:schemeIdx], "?#=%") {
		return schemeIdx, true
	}
	return -1, false
}

func hasPercentBeforeScheme(value string) bool {
	schemeIdx := strings.Index(value, "://")
	return schemeIdx > 0 && !strings.ContainsAny(value[:schemeIdx], "?#=") && strings.Contains(value[:schemeIdx], "%")
}

func hasRelativeURLDelimiter(value string) bool {
	delimIdx := strings.IndexAny(value, "?#")
	if delimIdx < 0 || (!strings.HasPrefix(value, "/") && strings.Contains(value[:delimIdx], "=")) {
		return false
	}
	if schemeIdx := strings.Index(value[:delimIdx], "://"); schemeIdx >= 0 && strings.Contains(value[:schemeIdx], "%") {
		return false
	}
	return true
}

func isEmbeddedURLSegment(value string) bool {
	_, ok := hasDirectSchemePrefix(value)
	return ok || hasRelativeURLDelimiter(value) || hasPercentBeforeScheme(value)
}

func redactSchemePrefix(value string, schemeIdx, depth int) (string, bool) {
	start := schemeIdx
	for start > 0 && isSchemeChar(value[start-1]) {
		start--
	}
	if start > 0 && isWordChar(value[start-1]) {
		prefix := redactPlainText(value[:start])
		rest, changed := redactTextDepth(value[start:], depth+1)
		return prefix + rest, changed || prefix != value[:start]
	}
	return redactTextDepth(value, depth+1)
}

func isSchemeChar(b byte) bool {
	return ('a' <= b && b <= 'z') || ('A' <= b && b <= 'Z') ||
		('0' <= b && b <= '9') || b == '+' || b == '.' || b == '-'
}

func isWordChar(b byte) bool {
	return ('a' <= b && b <= 'z') || ('A' <= b && b <= 'Z') || ('0' <= b && b <= '9') || b == '_'
}

func redactQueryValue(value string, depth int) (string, bool) {
	if value == "" {
		return "", false
	}
	if depth > maxNestedURLDepth {
		return redactedValue, true
	}
	result, changed := redactNestedValue(value, depth)
	if decoded, err := url.QueryUnescape(result); err == nil {
		if plain := redactPlainTextPreservingRedacted(decoded); plain != decoded {
			if decoded != result {
				return escapePreservingRedacted(plain), true
			}
			return plain, true
		}
	} else if plain := redactPlainTextPreservingRedacted(result); plain != result {
		return plain, true
	}
	return result, changed
}

// redactNestedValue redacts a value by its shape: a URL, a query, an encoded text or plain text.
func redactNestedValue(value string, depth int) (string, bool) {
	if schemeIdx, ok := hasDirectSchemePrefix(value); ok {
		return redactSchemePrefix(value, schemeIdx, depth)
	}
	if hasRelativeURLDelimiter(value) {
		return redactURLTokenDepth(value, depth+1)
	}
	if key, val, ok := strings.Cut(value, "="); ok && (key != "" || strings.ContainsAny(val, "&;")) && !hasPercentBeforeScheme(value) {
		return redactRawQueryCore(value, depth+1, false)
	}
	if strings.Contains(value, "%") {
		return redactPercentEncodedValue(value, depth)
	}
	if strings.Contains(value, "://") {
		return redactTextDepth(value, depth+1)
	}
	plain := redactPlainText(value)
	return plain, plain != value
}

func redactPercentEncodedValue(value string, depth int) (string, bool) {
	hidden := HideEncodedSearchText(value)
	decoded, err := url.QueryUnescape(hidden)
	if err != nil {
		decoded = tolerantQueryUnescape(hidden)
	}
	if decoded != hidden {
		if sanitized, changed := redactQueryValue(decoded, depth+1); changed {
			return escapePreservingRedacted(sanitized), true
		}
	} else if hasPercentBeforeScheme(hidden) {
		if sanitized, changed := redactSchemePrefix(hidden, strings.Index(hidden, "://"), depth); changed {
			return sanitized, true
		}
	}
	return hidden, hidden != value
}

func redactPlainTextPreservingRedacted(value string) string {
	if !strings.Contains(value, redactedValue) {
		return redactPlainText(value)
	}
	// Substitute literal redaction markers with a pattern delimiter so
	// token=<marker> is not re-matched by plain-text credential patterns.
	const placeholder = ";\x00"
	replaced := strings.ReplaceAll(value, redactedValue, placeholder)
	return strings.ReplaceAll(redactPlainText(replaced), placeholder, redactedValue)
}

func tolerantQueryUnescape(value string) string {
	var decoded strings.Builder
	decoded.Grow(len(value))
	for i := 0; i < len(value); {
		switch value[i] {
		case '+':
			decoded.WriteByte(' ')
			i++
		case '%':
			if i+2 < len(value) {
				if hi, ok := fromHexDigit(value[i+1]); ok {
					if lo, ok := fromHexDigit(value[i+2]); ok {
						decoded.WriteByte((hi << 4) | lo)
						i += 3
						continue
					}
				}
			}
			decoded.WriteByte('%')
			i++
		default:
			decoded.WriteByte(value[i])
			i++
		}
	}
	return decoded.String()
}

func fromHexDigit(b byte) (byte, bool) {
	switch {
	case '0' <= b && b <= '9':
		return b - '0', true
	case 'a' <= b && b <= 'f':
		return b - 'a' + 10, true
	case 'A' <= b && b <= 'F':
		return b - 'A' + 10, true
	default:
		return 0, false
	}
}

func escapePreservingRedacted(value string) string {
	return restoreLiteralRedacted(url.QueryEscape(value))
}

func restoreLiteralRedacted(value string) string {
	return strings.ReplaceAll(value, "%5BREDACTED%5D", redactedValue)
}

func classifyQueryKey(key string) (sensitive bool, searchText bool) {
	if decoded, err := url.QueryUnescape(key); err == nil {
		key = decoded
	}
	normalized := normalizeKey(key)
	if slices.ContainsFunc(searchTextParameters, func(name string) bool {
		return normalizeKey(name) == normalized
	}) {
		return true, true
	}
	if isSensitiveKey(key) {
		return true, false
	}
	switch normalized {
	case "code", "ticket", "ott", "signature", "sig", "nonce", "otp",
		"capability", "x-amz-credential", "x-amz-signature", "x-goog-signature":
		return true, false
	default:
		return false, false
	}
}

// The one list of query parameters that carry words typed into a search box.
var searchTextParameters = []string{"q", "search", "query", "full_name", "location", "loc"}

// SearchTextParameters names the query parameters that carry typed words.
func SearchTextParameters() []string {
	return slices.Clone(searchTextParameters)
}

func resolveSlogValue(value slog.Value) (resolved slog.Value) {
	defer func() {
		if recover() != nil {
			resolved = slog.StringValue(redactedValue)
		}
	}()
	for index := 0; index < 100; index++ {
		if value.Kind() != slog.KindLogValuer {
			return value
		}
		value = value.LogValuer().LogValue()
	}
	return slog.StringValue(redactedValue)
}

func redactAny(value any) (result any) {
	defer func() {
		if recover() != nil {
			result = redactedValue
		}
	}()
	if value == nil {
		return nil
	}
	if slogValue, ok := value.(slog.Value); ok {
		return redactAny(resolveSlogValue(slogValue).Any())
	}
	if err, ok := value.(error); ok {
		return redactString(err.Error())
	}
	if stringer, ok := value.(fmt.Stringer); ok {
		return redactString(stringer.String())
	}
	return redactReflect(reflect.ValueOf(value), 0)
}

func redactReflect(value reflect.Value, depth int) (result any) {
	defer func() {
		if recover() != nil {
			result = redactedValue
		}
	}()
	if !value.IsValid() {
		return nil
	}
	if depth > 16 {
		return redactedValue
	}
	return redactReflectValue(value, depth)
}

func redactReflectValue(value reflect.Value, depth int) any {
	switch value.Kind() {
	case reflect.Invalid:
		return nil
	case reflect.Interface:
		if value.IsNil() {
			return nil
		}
		return redactReflect(value.Elem(), depth+1)
	case reflect.String:
		return redactString(value.String())
	case reflect.Bool, reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32,
		reflect.Int64, reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32,
		reflect.Uint64, reflect.Uintptr, reflect.Float32, reflect.Float64,
		reflect.Complex64, reflect.Complex128:
		return redactNumeric(value)
	case reflect.Pointer:
		return redactPointer(value, depth)
	case reflect.Slice:
		return redactSlice(value, depth)
	case reflect.Array:
		return redactArray(value, depth)
	case reflect.Map:
		return redactMap(value, depth)
	case reflect.Struct:
		return redactStruct(value)
	case reflect.Chan, reflect.Func, reflect.UnsafePointer:
		// Unsupported values fail closed through the common return below.
	}
	return redactedValue
}

func redactNumeric(value reflect.Value) any {
	if value.CanInterface() {
		return value.Interface()
	}
	return redactedValue
}

func redactPointer(value reflect.Value, depth int) any {
	if value.IsNil() {
		return nil
	}
	return redactReflect(value.Elem(), depth+1)
}

func redactSlice(value reflect.Value, depth int) any {
	if value.IsNil() {
		return nil
	}
	if value.Type().Elem().Kind() == reflect.Uint8 {
		return redactString(string(value.Bytes()))
	}
	result := make([]any, value.Len())
	for index := 0; index < value.Len(); index++ {
		result[index] = redactReflect(value.Index(index), depth+1)
	}
	return result
}

func redactArray(value reflect.Value, depth int) any {
	result := make([]any, value.Len())
	for index := 0; index < value.Len(); index++ {
		result[index] = redactReflect(value.Index(index), depth+1)
	}
	return result
}

func redactMap(value reflect.Value, depth int) any {
	if value.IsNil() {
		return nil
	}
	result := make(map[string]any, value.Len())
	iter := value.MapRange()
	for iter.Next() {
		key := redactMapKey(iter.Key())
		if isSensitiveKey(key) {
			result[key] = redactedValue
			continue
		}
		// JSON object keys are still user-controlled strings. Sanitize
		// recognizable email/phone material before preserving the key so a
		// map such as {"person@example.edu": "..."} cannot bypass the
		// value-oriented redaction pass.
		result[redactString(key)] = redactReflect(iter.Value(), depth+1)
	}
	return result
}

func redactMapKey(value reflect.Value) string {
	if value.Kind() == reflect.String {
		return value.String()
	}
	if value.CanInterface() {
		return fmt.Sprint(value.Interface())
	}
	return "[REDACTED_KEY]"
}

func redactStruct(value reflect.Value) any {
	if value.CanInterface() {
		if encoded, err := json.Marshal(value.Interface()); err == nil {
			var decoded any
			if json.Unmarshal(encoded, &decoded) == nil {
				return redactAny(decoded)
			}
		}
	}
	// Never fall back to the raw value: fmt.Stringer/error values were
	// handled above, while an arbitrary String() may contain credentials.
	return redactedValue
}
