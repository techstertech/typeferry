// Package httptransport mounts TypeFerry's POST /__h protocol on net/http.
package httptransport

import (
	"context"
	"errors"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/leonardoventurini/typeferry/typeferry-go/ejson"
	authidentity "github.com/leonardoventurini/typeferry/typeferry-go/internal/identity"
	"github.com/leonardoventurini/typeferry/typeferry-go/protocol"
	"github.com/leonardoventurini/typeferry/typeferry-go/runtime"
)

const (
	defaultBodyLimit   = 4 * 1024 * 1024
	defaultRateMax     = 120
	defaultRateWindow  = time.Minute
	defaultAuthTimeout = 5 * time.Second
	maxLimiterEntries  = 100_000
)

var validClientID = regexp.MustCompile(`^[a-zA-Z0-9-]{1,64}$`)

type Options struct {
	// Origins is unrestricted when nil; a non-nil empty slice denies named origins.
	Origins []string
	// AllowOriginless admits missing Origin headers only for this HTTP handler.
	AllowOriginless  bool
	MaxBodyBytes     int64
	DisableRateLimit bool
	RateLimitMax     int
	RateLimitWindow  time.Duration
	AuthTimeout      time.Duration
	ClientAddress    func(*http.Request) string
	// DisableSecurityHeaders disables all default HTTP security response headers.
	DisableSecurityHeaders bool
	// SecurityHeaders overrides individual HTTP security response headers.
	SecurityHeaders *SecurityHeadersOptions
}

type limiter struct {
	mu        sync.Mutex
	entries   map[string][]time.Time
	max       int
	window    time.Duration
	lastSweep time.Time
}

func (limit *limiter) sweepLocked(now time.Time) {
	for entryKey, instants := range limit.entries {
		kept := instants[:0]
		for _, instant := range instants {
			if now.Sub(instant) < limit.window {
				kept = append(kept, instant)
			}
		}
		if len(kept) == 0 {
			delete(limit.entries, entryKey)
		} else {
			limit.entries[entryKey] = kept
		}
	}
	limit.lastSweep = now
}

func (limit *limiter) consume(key string) (bool, int, time.Duration) {
	limit.mu.Lock()
	defer limit.mu.Unlock()
	now := time.Now()
	if limit.lastSweep.IsZero() || now.Sub(limit.lastSweep) >= limit.window {
		limit.sweepLocked(now)
	}
	old := limit.entries[key]
	kept := old[:0]
	for _, instant := range old {
		if now.Sub(instant) < limit.window {
			kept = append(kept, instant)
		}
	}
	if _, exists := limit.entries[key]; !exists && len(limit.entries) >= maxLimiterEntries {
		// Evict one entry when saturated so distinct-IP floods remain bounded.
		for k := range limit.entries {
			delete(limit.entries, k)
			break
		}
	}
	if len(kept) >= limit.max {
		limit.entries[key] = kept
		return false, 0, limit.window - now.Sub(kept[0])
	}
	kept = append(kept, now)
	limit.entries[key] = kept
	return true, limit.max - len(kept), limit.window - now.Sub(kept[0])
}

// Handler applies transport-level origin, size, and rate policy before calling
// an application-owned Server. It never binds a listener itself.
type Handler struct {
	server          *runtime.Server
	options         Options
	origins         map[string]struct{}
	limit           *limiter
	securityHeaders []securityHeader
}

func New(server *runtime.Server, options Options) *Handler {
	production := isProductionEnv()
	if options.Origins == nil && production {
		log.Printf("[TypeFerry] HTTP transport started without an origins allowlist in production")
	}
	if options.MaxBodyBytes <= 0 {
		options.MaxBodyBytes = defaultBodyLimit
	}
	if options.RateLimitMax <= 0 {
		options.RateLimitMax = defaultRateMax
	}
	if options.RateLimitWindow <= 0 {
		options.RateLimitWindow = defaultRateWindow
	}
	if options.AuthTimeout <= 0 {
		options.AuthTimeout = defaultAuthTimeout
	}
	var origins map[string]struct{}
	if options.Origins != nil {
		origins = make(map[string]struct{}, len(options.Origins))
	}
	for _, origin := range options.Origins {
		origins[origin] = struct{}{}
	}
	handler := &Handler{
		server:          server,
		options:         options,
		origins:         origins,
		securityHeaders: resolveSecurityHeaders(options.DisableSecurityHeaders, options.SecurityHeaders, production),
	}
	if !options.DisableRateLimit {
		handler.limit = &limiter{entries: make(map[string][]time.Time), max: options.RateLimitMax, window: options.RateLimitWindow}
	}
	return handler
}

func (handler *Handler) ServeHTTP(response http.ResponseWriter, request *http.Request) {
	applySecurityHeaders(response, handler.securityHeaders)
	if request.URL.Path != protocol.HTTPPath {
		http.NotFound(response, request)
		return
	}
	if request.Method != http.MethodPost {
		response.WriteHeader(http.StatusMethodNotAllowed)
		return
	}
	originValues := request.Header.Values("Origin")
	if len(originValues) > 1 {
		response.WriteHeader(http.StatusForbidden)
		return
	}
	originPresent := len(originValues) == 1
	origin := ""
	if originPresent {
		origin = originValues[0]
	}
	if !handler.originAllowed(origin, originPresent) {
		response.WriteHeader(http.StatusForbidden)
		return
	}
	address := handler.clientAddress(request)
	if handler.limit != nil {
		allowed, remaining, reset := handler.limit.consume(address)
		response.Header().Set("RateLimit-Limit", intString(handler.limit.max))
		response.Header().Set("RateLimit-Remaining", intString(remaining))
		resetSeconds := reset / time.Second
		if reset%time.Second > 0 {
			resetSeconds++
		}
		response.Header().Set("RateLimit-Reset", intString(int(resetSeconds)))
		if !allowed {
			response.WriteHeader(http.StatusTooManyRequests)
			return
		}
	}
	if request.ContentLength > handler.options.MaxBodyBytes {
		response.WriteHeader(http.StatusRequestEntityTooLarge)
		return
	}
	limitedBody := http.MaxBytesReader(response, request.Body, handler.options.MaxBodyBytes)
	body, err := io.ReadAll(limitedBody)
	if err != nil {
		var maxErr *http.MaxBytesError
		if errors.As(err, &maxErr) {
			response.WriteHeader(http.StatusRequestEntityTooLarge)
			return
		}
		response.WriteHeader(http.StatusBadRequest)
		return
	}
	handler.dispatch(response, request, address, string(body))
}

func isProductionEnv() bool {
	for _, key := range []string{"TYPEFERRY_ENV", "NODE_ENV", "GO_ENV"} {
		if os.Getenv(key) == "production" {
			return true
		}
	}
	return false
}

func (handler *Handler) originAllowed(origin string, present bool) bool {
	if handler.origins == nil {
		return true
	}
	if !present {
		return handler.options.AllowOriginless
	}
	if origin == "" {
		return false
	}
	_, allowed := handler.origins[origin]
	return allowed
}

func (handler *Handler) clientAddress(request *http.Request) string {
	if handler.options.ClientAddress != nil {
		return handler.options.ClientAddress(request)
	}
	address := request.RemoteAddr
	if host, _, err := net.SplitHostPort(address); err == nil {
		return host
	}
	return address
}

func (handler *Handler) dispatch(response http.ResponseWriter, request *http.Request, address, body string) {
	codec := handler.server.Codec()
	transport, err := codec.Parse(body)
	if err != nil || transport.Kind() != ejson.KindObject {
		handler.writeError(response, protocol.ErrorInvalidRequest, "", "", nil, false)
		return
	}
	payload, ok := transport.Lookup("payload")
	if !ok || payload.Kind() != ejson.KindObject {
		handler.writeError(response, protocol.ErrorInvalidRequest, "", "", nil, false)
		return
	}
	methodValue, _ := payload.Lookup("method")
	methodName, _ := methodValue.Text()
	voidValue, _ := payload.Lookup("void")
	isVoid, _ := voidValue.Boolean()
	if methodName == "" || !handler.server.HasMethod(methodName) {
		handler.writeError(response, protocol.ErrorMethodNotFound, "", methodName, nil, isVoid)
		return
	}

	clientID := request.Header.Get("X-Client-Id")
	if !validClientID.MatchString(clientID) {
		clientID = ""
	}
	client := runtime.NewClient(clientID)
	headers := make(map[string]string, len(request.Header))
	for name, values := range request.Header {
		if len(values) > 0 {
			lower := strings.ToLower(name)
			if lower == "cookie" {
				headers[lower] = strings.Join(values, "; ")
			} else {
				headers[lower] = strings.Join(values, ", ")
			}
		}
	}
	client.SetRequestMetadata(headers, address, request.UserAgent())
	rawContext, ok := transport.Lookup("context")
	if !ok {
		rawContext = ejson.Object()
	}
	authInput := handler.server.FilterContext(rawContext)
	if token := request.Header.Get("X-Api-Key"); token != "" && token != "undefined" {
		authInput = setField(authInput, "token", ejson.String(strings.TrimPrefix(token, "Bearer ")))
	}
	if err := handler.authenticate(request.Context(), client, authInput); err != nil {
		flushResponseHeaders(response, client)
		handler.writeError(response, protocol.ErrorInternal, "", "", nil, isVoid)
		return
	}
	params, ok := payload.Lookup("params")
	if !ok {
		params = ejson.Null()
	}
	result, err := handler.server.Call(request.Context(), methodName, params, client)
	uuidValue, _ := payload.Lookup("uuid")
	uuid, _ := uuidValue.Text()
	if err != nil {
		flushResponseHeaders(response, client)
		message := protocol.ErrorInternal
		var public runtime.PublicError
		var validation *runtime.SchemaValidationError
		switch {
		case errors.As(err, &validation):
			message = validation.Error()
			handler.writeError(response, message, uuid, "", validation.Errors(), isVoid)
			return
		case errors.As(err, &public):
			message = public.Error()
			if message == protocol.ErrorMethodForbidden {
				handler.writeError(response, message, "", methodName, nil, isVoid)
				return
			}
		default:
			log.Printf("TypeFerry HTTP dispatch failed: %T", err)
		}
		handler.writeError(response, message, uuid, "", nil, isVoid)
		return
	}
	fields := []ejson.Field{{Key: "type", Value: ejson.String("result")}}
	if uuid != "" {
		fields = append(fields, ejson.Field{Key: "uuid", Value: ejson.String(uuid)})
	}
	fields = append(fields, ejson.Field{Key: "method", Value: ejson.String(methodName)}, ejson.Field{Key: "result", Value: result})
	encoded, err := codec.Stringify(ejson.Object(fields...), false)
	if err != nil {
		flushResponseHeaders(response, client)
		handler.writeError(response, protocol.ErrorInternal, uuid, "", nil, isVoid)
		return
	}
	flushResponseHeaders(response, client)
	writeBody(response, encoded)
}

func flushResponseHeaders(response http.ResponseWriter, client *runtime.Client) {
	for _, header := range client.ResponseHeaders() {
		response.Header().Add(header.Name, header.Value)
	}
}

func (handler *Handler) writeError(response http.ResponseWriter, message, uuid, method string, issues []string, silent bool) {
	if silent {
		writeBody(response, "")
		return
	}
	fields := []ejson.Field{{Key: "type", Value: ejson.String("error")}, {Key: "message", Value: ejson.String(message)}}
	if uuid != "" {
		fields = append(fields, ejson.Field{Key: "uuid", Value: ejson.String(uuid)})
	}
	if method != "" {
		fields = append(fields, ejson.Field{Key: "method", Value: ejson.String(method)})
	}
	if issues != nil {
		items := make([]ejson.Value, len(issues))
		for index, issue := range issues {
			items[index] = ejson.String(issue)
		}
		fields = append(fields, ejson.Field{Key: "errors", Value: ejson.Array(items...)})
	}
	encoded, err := handler.server.Codec().Stringify(ejson.Object(fields...), false)
	if err != nil {
		response.WriteHeader(http.StatusInternalServerError)
		return
	}
	writeBody(response, encoded)
}

func writeBody(response http.ResponseWriter, body string) {
	response.Header().Set("Content-Type", "text/plain; charset=utf-8")
	response.Header().Set("Content-Length", intString(len(body)))
	response.WriteHeader(http.StatusOK)
	_, _ = io.WriteString(response, body)
}

func setField(object ejson.Value, key string, value ejson.Value) ejson.Value {
	fields := object.Fields()
	for index := range fields {
		if fields[index].Key == key {
			fields[index].Value = value
			return ejson.Object(fields...)
		}
	}
	return ejson.Object(append(fields, ejson.Field{Key: key, Value: value})...)
}

type authOutcome struct {
	identity ejson.Value
	err      error
}

func (handler *Handler) authenticate(ctx context.Context, client *runtime.Client, input ejson.Value) error {
	authCtx, cancel := context.WithTimeout(ctx, handler.options.AuthTimeout)
	defer cancel()
	done := make(chan authOutcome, 1)
	go func() {
		identity, err := handler.server.AuthenticateValue(authCtx, client, input)
		done <- authOutcome{identity: identity, err: err}
	}()
	select {
	case outcome := <-done:
		if outcome.err != nil {
			client.SetAuthenticated(false)
			client.SetContext(ejson.Null())
			return outcome.err
		}
		authenticated := authidentity.Accepted(outcome.identity)
		client.SetAuthenticated(authenticated)
		if authenticated {
			client.SetContext(outcome.identity)
		} else {
			client.SetContext(ejson.Null())
		}
		return nil
	case <-authCtx.Done():
		return authCtx.Err()
	}
}

func intString(value int) string { return strconv.Itoa(value) }
