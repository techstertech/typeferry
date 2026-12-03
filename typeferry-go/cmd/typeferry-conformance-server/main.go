package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/leonardoventurini/typeferry/typeferry-go/ejson"
	"github.com/leonardoventurini/typeferry/typeferry-go/httptransport"
	"github.com/leonardoventurini/typeferry/typeferry-go/protocol"
	"github.com/leonardoventurini/typeferry/typeferry-go/redistransport"
	"github.com/leonardoventurini/typeferry/typeferry-go/runtime"
	"github.com/leonardoventurini/typeferry/typeferry-go/websocket"
	"github.com/redis/go-redis/v9"
)

const schemaVersion = 1

var goCapabilities = []string{
	"ejson",
	"http",
	"ws",
	"multi_client",
	"frame_size_limit",
	"origin_admission",
	"body_limit",
	"rate_limit",
	"response_headers",
	"auth",
	"cache",
	"rooms",
	"room_caps",
	"redis_codec",
	"room_name",
	"auth_primitives",
	"concurrency_latch",
}

type latchRegistry struct {
	mu      sync.Mutex
	waiting map[string]chan struct{}
}

func newLatchRegistry() *latchRegistry {
	return &latchRegistry{waiting: make(map[string]chan struct{})}
}

func (r *latchRegistry) wait(ctx context.Context, key string) (string, error) {
	r.mu.Lock()
	if _, found := r.waiting[key]; found {
		r.mu.Unlock()
		return "", runtime.PublicError("wait key already active")
	}
	release := make(chan struct{})
	r.waiting[key] = release
	r.mu.Unlock()
	defer func() {
		r.mu.Lock()
		delete(r.waiting, key)
		r.mu.Unlock()
	}()
	select {
	case <-release:
		return "released", nil
	case <-ctx.Done():
		return "", ctx.Err()
	}
}

func (r *latchRegistry) release(key string) bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	ch, found := r.waiting[key]
	if found {
		select {
		case <-ch:
		default:
			close(ch)
		}
	}
	return found
}

func (r *latchRegistry) releaseAll() {
	r.mu.Lock()
	defer r.mu.Unlock()
	for key, ch := range r.waiting {
		select {
		case <-ch:
		default:
			close(ch)
		}
		delete(r.waiting, key)
	}
}

type activeRuntime struct {
	server      *runtime.Server
	httpHandler http.Handler
	wsHandler   *websocket.Handler
	redisClient *redistransport.Client
	latches     *latchRegistry
}

func resolveTestRedisURL() string {
	if value := os.Getenv("REDIS_URL"); value != "" {
		return value
	}
	return os.Getenv("TYPEFERRY_TEST_REDIS_URL")
}

func (a *activeRuntime) close() {
	if a == nil {
		return
	}
	if a.latches != nil {
		a.latches.releaseAll()
	}
	if a.wsHandler != nil {
		_ = a.wsHandler.Close()
	}
	if a.server != nil {
		_ = a.server.Close()
	}
	if a.redisClient != nil {
		_ = a.redisClient.Close()
	}
}

type serverOptionsPayload struct {
	Origins            *[]string `json:"origins"`
	AllowOriginless    bool      `json:"allowOriginless"`
	MaxBodyBytes       int64     `json:"maxBodyBytes"`
	MaxWsMessageBytes  int64     `json:"maxWsMessageBytes"`
	RateLimitMax       int       `json:"rateLimitMax"`
	RateLimitWindowMs  int       `json:"rateLimitWindowMs"`
	DisableRateLimit   *bool     `json:"disableRateLimit"`
	RedisEnabled       bool      `json:"redisEnabled"`
	RedisSigningSecret string    `json:"redisSigningSecret"`
}

type handlerPayload struct {
	Kind    string          `json:"kind"`
	Value   json.RawMessage `json:"value"`
	Message string          `json:"message"`
	Detail  string          `json:"detail"`
	Headers [][]string      `json:"headers"`
}

type schemaIssuePayload struct {
	Path    []string `json:"path"`
	Message string   `json:"message"`
}

type schemaPayload struct {
	RejectAll bool                 `json:"rejectAll"`
	Issues    []schemaIssuePayload `json:"issues"`
}

type methodPayload struct {
	Name      string         `json:"name"`
	Handler   handlerPayload `json:"handler"`
	Protected bool           `json:"protected"`
	Cache     bool           `json:"cache"`
	Schema    *schemaPayload `json:"schema"`
}

type eventPayload struct {
	Name              string `json:"name"`
	Protected         bool   `json:"protected"`
	User              bool   `json:"user"`
	ExcludeOriginator bool   `json:"excludeOriginator"`
	Cluster           bool   `json:"cluster"`
}

type authPayload struct {
	AcceptToken string `json:"acceptToken"`
	User        struct {
		ID string `json:"_id"`
	} `json:"user"`
}

type configurePayload struct {
	ServerOptions *serverOptionsPayload `json:"serverOptions"`
	Methods       []methodPayload       `json:"methods"`
	Events        []eventPayload        `json:"events"`
	Auth          *authPayload          `json:"auth"`
}

type emitPayload struct {
	Channel     string          `json:"channel"`
	Event       string          `json:"event"`
	Params      json.RawMessage `json:"params"`
	ExcludeUUID string          `json:"excludeUuid"`
}

type inspectPayload struct {
	Kind    string `json:"kind"`
	Channel string `json:"channel"`
	Event   string `json:"event"`
	UUID    string `json:"uuid"`
}

func parseEjsonRaw(codec *ejson.Codec, raw json.RawMessage) (ejson.Value, error) {
	if len(raw) == 0 {
		return ejson.Null(), nil
	}
	return codec.Parse(string(raw))
}

func buildIRHandler(codec *ejson.Codec, spec handlerPayload, latches *latchRegistry) (runtime.Handler, error) {
	switch spec.Kind {
	case "const":
		value, err := parseEjsonRaw(codec, spec.Value)
		if err != nil {
			return nil, err
		}
		return func(context.Context, *runtime.Client, ejson.Value) (ejson.Value, error) {
			return value, nil
		}, nil

	case "echo":
		return func(_ context.Context, _ *runtime.Client, params ejson.Value) (ejson.Value, error) {
			return params, nil
		}, nil

	case "add_two_integers":
		return func(_ context.Context, _ *runtime.Client, params ejson.Value) (ejson.Value, error) {
			left, _ := params.Lookup("a")
			right, _ := params.Lookup("b")
			a, _ := left.Integer()
			b, _ := right.Integer()
			return ejson.Int(a + b), nil
		}, nil

	case "increment_counter":
		var count atomic.Int64
		return func(context.Context, *runtime.Client, ejson.Value) (ejson.Value, error) {
			return ejson.Int(count.Add(1)), nil
		}, nil

	case "return_user_id":
		return func(_ context.Context, client *runtime.Client, _ ejson.Value) (ejson.Value, error) {
			if client.UserID() == "" {
				return ejson.Null(), nil
			}
			return ejson.String(client.UserID()), nil
		}, nil

	case "inspect_client":
		return func(_ context.Context, client *runtime.Client, _ ejson.Value) (ejson.Value, error) {
			userVal := ejson.Null()
			if client.UserID() != "" {
				userVal = ejson.String(client.UserID())
			}
			return ejson.Object(
				ejson.Field{Key: "uuid", Value: ejson.String(client.ID())},
				ejson.Field{Key: "remoteAddress", Value: ejson.String(client.RemoteAddress())},
				ejson.Field{Key: "userId", Value: userVal},
			), nil
		}, nil

	case "public_error":
		msg := spec.Message
		return func(context.Context, *runtime.Client, ejson.Value) (ejson.Value, error) {
			return ejson.Null(), runtime.PublicError(msg)
		}, nil

	case "internal_error":
		detail := spec.Detail
		return func(context.Context, *runtime.Client, ejson.Value) (ejson.Value, error) {
			return ejson.Null(), errors.New(detail)
		}, nil

	case "set_response_headers":
		value, err := parseEjsonRaw(codec, spec.Value)
		if err != nil {
			return nil, err
		}
		pairs := spec.Headers
		return func(_ context.Context, client *runtime.Client, _ ejson.Value) (ejson.Value, error) {
			for _, pair := range pairs {
				if len(pair) == 2 {
					client.AddResponseHeader(pair[0], pair[1])
				}
			}
			return value, nil
		}, nil

	case "latch_wait":
		return func(ctx context.Context, _ *runtime.Client, params ejson.Value) (ejson.Value, error) {
			keyVal, _ := params.Lookup("key")
			key, _ := keyVal.Text()
			result, err := latches.wait(ctx, key)
			if err != nil {
				return ejson.Null(), err
			}
			return ejson.String(result), nil
		}, nil

	case "latch_release":
		return func(_ context.Context, _ *runtime.Client, params ejson.Value) (ejson.Value, error) {
			keyVal, _ := params.Lookup("key")
			key, _ := keyVal.Text()
			return ejson.Bool(latches.release(key)), nil
		}, nil

	default:
		return nil, fmt.Errorf("unknown IR handler kind %q", spec.Kind)
	}
}

func buildConfiguredRuntime(setup configurePayload) (*activeRuntime, error) {
	server := runtime.NewServer()
	latches := newLatchRegistry()

	for _, m := range setup.Methods {
		handler, err := buildIRHandler(server.Codec(), m.Handler, latches)
		if err != nil {
			return nil, err
		}
		options := runtime.MethodOptions{
			Protected: m.Protected,
			Cache:     m.Cache,
		}
		if m.Schema != nil && m.Schema.RejectAll {
			issues := make([]runtime.ValidationIssue, 0, len(m.Schema.Issues))
			for _, issue := range m.Schema.Issues {
				issues = append(issues, runtime.ValidationIssue{
					Path:    issue.Path,
					Message: issue.Message,
				})
			}
			options.Validate = func(value ejson.Value) (ejson.Value, []runtime.ValidationIssue) {
				return value, issues
			}
		}
		if err := server.AddMethod(m.Name, handler, options); err != nil {
			return nil, err
		}
	}

	for _, ev := range setup.Events {
		if err := server.AddEvent(ev.Name, runtime.EventOptions{
			Protected:         ev.Protected,
			User:              ev.User,
			ExcludeOriginator: ev.ExcludeOriginator,
			Cluster:           ev.Cluster,
		}); err != nil {
			return nil, err
		}
	}

	if setup.Auth != nil {
		accept := setup.Auth.AcceptToken
		userID := setup.Auth.User.ID
		if err := server.SetAuth(
			func(_ context.Context, _ *runtime.Client, input ejson.Value) (ejson.Value, error) {
				token, _ := input.Lookup("token")
				text, _ := token.Text()
				if text != accept {
					return ejson.Null(), nil
				}
				return ejson.Object(ejson.Field{
					Key:   "user",
					Value: ejson.Object(ejson.Field{Key: "_id", Value: ejson.String(userID)}),
				}), nil
			},
			func(context.Context, *runtime.Client, ejson.Value) (ejson.Value, error) {
				return ejson.Bool(true), nil
			},
		); err != nil {
			return nil, err
		}
	}

	httpOpts := httptransport.Options{DisableRateLimit: true}
	wsOpts := websocket.Options{DisableRateLimit: true}

	if setup.ServerOptions != nil {
		o := setup.ServerOptions
		if o.Origins != nil {
			origins := append([]string{}, (*o.Origins)...)
			httpOpts.Origins = origins
			wsOpts.Origins = origins
		}
		httpOpts.AllowOriginless = o.AllowOriginless
		wsOpts.AllowOriginless = o.AllowOriginless
		if o.MaxBodyBytes > 0 {
			httpOpts.MaxBodyBytes = o.MaxBodyBytes
		}
		if o.MaxWsMessageBytes > 0 {
			wsOpts.MaxMessageBytes = o.MaxWsMessageBytes
		}
		if o.DisableRateLimit != nil && *o.DisableRateLimit {
			httpOpts.DisableRateLimit = true
		} else if o.RateLimitMax > 0 {
			httpOpts.DisableRateLimit = false
			httpOpts.RateLimitMax = o.RateLimitMax
			if o.RateLimitWindowMs > 0 {
				httpOpts.RateLimitWindow = time.Duration(o.RateLimitWindowMs) * time.Millisecond
			}
		}
	}

	var redisClient *redistransport.Client
	if setup.ServerOptions != nil && setup.ServerOptions.RedisEnabled {
		redisURL := resolveTestRedisURL()
		if redisURL == "" {
			return nil, errors.New("redisEnabled requested without REDIS_URL or TYPEFERRY_TEST_REDIS_URL")
		}
		redisOpts, err := redis.ParseURL(redisURL)
		if err != nil {
			return nil, err
		}
		connectCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		redisClient, err = redistransport.ConnectWithOptions(
			connectCtx,
			server,
			redisOpts,
			redistransport.Options{SigningSecret: setup.ServerOptions.RedisSigningSecret},
		)
		if err != nil {
			return nil, err
		}
	}

	return &activeRuntime{
		server:      server,
		httpHandler: httptransport.New(server, httpOpts),
		wsHandler:   websocket.New(server, wsOpts),
		redisClient: redisClient,
		latches:     latches,
	}, nil
}

func buildDefaultRuntime() *activeRuntime {
	server := runtime.NewServer()
	latches := newLatchRegistry()

	register(server, "add", func(_ context.Context, _ *runtime.Client, params ejson.Value) (ejson.Value, error) {
		left, _ := params.Lookup("a")
		right, _ := params.Lookup("b")
		a, _ := left.Integer()
		b, _ := right.Integer()
		return ejson.Int(a + b), nil
	}, runtime.MethodOptions{})
	register(server, "echo", func(_ context.Context, _ *runtime.Client, params ejson.Value) (ejson.Value, error) {
		return params, nil
	}, runtime.MethodOptions{})
	registerMethodContract(server)
	register(server, "whoami", func(_ context.Context, client *runtime.Client, _ ejson.Value) (ejson.Value, error) {
		return ejson.String(client.UserID()), nil
	}, runtime.MethodOptions{Protected: true})
	if err := server.AddEvent("ping.tick", runtime.EventOptions{}); err != nil {
		log.Fatal(err)
	}
	register(server, "emit_ping", func(ctx context.Context, _ *runtime.Client, params ejson.Value) (ejson.Value, error) {
		channel, _ := params.Lookup("channel")
		name, _ := channel.Text()
		value, _ := params.Lookup("params")
		return ejson.Bool(true), server.EmitEvent(ctx, "ping.tick", name, value)
	}, runtime.MethodOptions{})
	if err := server.SetAuth(func(_ context.Context, _ *runtime.Client, input ejson.Value) (ejson.Value, error) {
		token, _ := input.Lookup("token")
		text, _ := token.Text()
		if text != "good-token" {
			return ejson.Null(), nil
		}
		return ejson.Object(ejson.Field{Key: "user", Value: ejson.Object(ejson.Field{Key: "_id", Value: ejson.String("u1")})}), nil
	}, func(context.Context, *runtime.Client, ejson.Value) (ejson.Value, error) {
		return ejson.Bool(true), nil
	}); err != nil {
		log.Fatal(err)
	}

	register(server, "wait_for_release", func(ctx context.Context, _ *runtime.Client, params ejson.Value) (ejson.Value, error) {
		keyValue, _ := params.Lookup("key")
		key, _ := keyValue.Text()
		result, err := latches.wait(ctx, key)
		if err != nil {
			return ejson.Null(), err
		}
		return ejson.String(result), nil
	}, runtime.MethodOptions{})
	register(server, "release_wait", func(_ context.Context, _ *runtime.Client, params ejson.Value) (ejson.Value, error) {
		keyValue, _ := params.Lookup("key")
		key, _ := keyValue.Text()
		return ejson.Bool(latches.release(key)), nil
	}, runtime.MethodOptions{})

	return &activeRuntime{
		server:      server,
		httpHandler: httptransport.New(server, httptransport.Options{DisableRateLimit: true}),
		wsHandler:   websocket.New(server, websocket.Options{}),
		latches:     latches,
	}
}

func writeJSON(w http.ResponseWriter, status int, body any) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(body)
}

func main() {
	var mu sync.RWMutex
	active := buildDefaultRuntime()
	defer func() {
		mu.Lock()
		prev := active
		active = nil
		mu.Unlock()
		prev.close()
	}()

	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if strings.HasPrefix(r.URL.Path, "/__test/") {
			switch {
			case r.Method == http.MethodGet && r.URL.Path == "/__test/capabilities":
				caps := append([]string{}, goCapabilities...)
				if resolveTestRedisURL() != "" {
					caps = append(caps, "redis")
				}
				writeJSON(w, http.StatusOK, map[string]any{
					"target":        "go",
					"schemaVersion": schemaVersion,
					"capabilities":  caps,
				})
				return

			case r.Method == http.MethodPost && r.URL.Path == "/__test/configure":
				var payload configurePayload
				if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
					writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
					return
				}
				next, err := buildConfiguredRuntime(payload)
				if err != nil {
					writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
					return
				}
				mu.Lock()
				prev := active
				active = next
				mu.Unlock()
				prev.close()
				writeJSON(w, http.StatusOK, map[string]any{"ok": true})
				return

			case r.Method == http.MethodPost && r.URL.Path == "/__test/emit":
				var payload emitPayload
				if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
					writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
					return
				}
				mu.RLock()
				current := active
				mu.RUnlock()
				params, err := parseEjsonRaw(current.server.Codec(), payload.Params)
				if err != nil {
					writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
					return
				}
				if payload.ExcludeUUID != "" && params.Kind() == ejson.KindObject {
					fields := append([]ejson.Field{}, params.Fields()...)
					fields = append(fields, ejson.Field{Key: "uuid", Value: ejson.String(payload.ExcludeUUID)})
					params = ejson.Object(fields...)
				}
				if err := current.server.EmitEvent(r.Context(), payload.Event, payload.Channel, params); err != nil {
					writeJSON(w, http.StatusInternalServerError, map[string]any{"ok": false, "error": err.Error()})
					return
				}
				writeJSON(w, http.StatusOK, map[string]any{"ok": true})
				return

			case r.Method == http.MethodPost && r.URL.Path == "/__test/inspect":
				var payload inspectPayload
				if err := json.NewDecoder(r.Body).Decode(&payload); err != nil {
					writeJSON(w, http.StatusBadRequest, map[string]any{"ok": false, "error": err.Error()})
					return
				}
				mu.RLock()
				current := active
				mu.RUnlock()
				switch payload.Kind {
				case "roomSize":
					writeJSON(w, http.StatusOK, map[string]any{
						"roomSize": current.server.RoomSize(payload.Channel, payload.Event),
					})
				case "clientCount":
					writeJSON(w, http.StatusOK, map[string]any{
						"clientCount": len(current.server.ClientSnapshot()),
					})
				case "clientAuthenticated":
					client := current.server.Client(payload.UUID)
					writeJSON(w, http.StatusOK, map[string]any{
						"authenticated": client != nil && client.Authenticated(),
					})
				default:
					writeJSON(w, http.StatusBadRequest, map[string]any{"error": "unknown inspect query"})
				}
				return

			default:
				http.NotFound(w, r)
				return
			}
		}

		mu.RLock()
		current := active
		mu.RUnlock()

		switch r.URL.Path {
		case protocol.HTTPPath:
			current.httpHandler.ServeHTTP(w, r)
		case protocol.WebSocketPath:
			current.wsHandler.ServeHTTP(w, r)
		default:
			http.NotFound(w, r)
		}
	})

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		log.Fatal(err)
	}
	fmt.Fprintf(os.Stderr, "TYPEFERRY_PORT=%d\n", listener.Addr().(*net.TCPAddr).Port)
	httpServer := &http.Server{
		Handler:           handler,
		ReadHeaderTimeout: 5 * time.Second,
	}
	if err := httpServer.Serve(listener); err != nil {
		log.Fatal(err)
	}
}

// These declarations exercise runtime options through both real client
// transports. They do not recognize fixture names or bypass the normal codec,
// validation, middleware, cache, event or authorization paths.
func registerMethodContract(server *runtime.Server) {
	register(server, "public_error", func(context.Context, *runtime.Client, ejson.Value) (ejson.Value, error) {
		return ejson.Null(), runtime.PublicError("application rejected this input")
	}, runtime.MethodOptions{})
	register(server, "internal_error", func(context.Context, *runtime.Client, ejson.Value) (ejson.Value, error) {
		return ejson.Null(), errors.New("private failure detail must stay internal")
	}, runtime.MethodOptions{})
	register(server, "validated", func(_ context.Context, _ *runtime.Client, params ejson.Value) (ejson.Value, error) {
		return params, nil
	}, runtime.MethodOptions{
		Validate: func(params ejson.Value) (ejson.Value, []runtime.ValidationIssue) {
			value, _ := params.Lookup("amount")
			amount, number := value.Number()
			if !number || amount <= 0 {
				return ejson.Null(), []runtime.ValidationIssue{{Path: []string{"amount"}, Message: "positive number required"}}
			}
			return ejson.Object(ejson.Field{Key: "amount", Value: value}), nil
		},
		Middleware: []runtime.Middleware{func(_ context.Context, _ *runtime.Client, params ejson.Value) (ejson.Value, error) {
			value, _ := params.Lookup("amount")
			amount, _ := value.Number()
			return ejson.Object(ejson.Field{Key: "amount", Value: ejson.Float(amount * 2)}, ejson.Field{Key: "validated", Value: ejson.Bool(true)}), nil
		}},
	})
	var count atomic.Int64
	register(server, "cached_counter", func(_ context.Context, _ *runtime.Client, params ejson.Value) (ejson.Value, error) {
		return ejson.Object(ejson.Field{Key: "count", Value: ejson.Int(count.Add(1))}, ejson.Field{Key: "params", Value: params}), nil
	}, runtime.MethodOptions{Cache: true})
	for _, declaration := range []struct {
		name    string
		options runtime.EventOptions
	}{
		{"protected.tick", runtime.EventOptions{Protected: true}},
		{"user.tick", runtime.EventOptions{User: true}},
		{"excluded.tick", runtime.EventOptions{ExcludeOriginator: true}},
	} {
		if err := server.AddEvent(declaration.name, declaration.options); err != nil {
			log.Fatal(err)
		}
	}
	register(server, "emit_event", func(ctx context.Context, _ *runtime.Client, params ejson.Value) (ejson.Value, error) {
		event, _ := params.Lookup("event")
		name, _ := event.Text()
		channel, _ := params.Lookup("channel")
		room, _ := channel.Text()
		value, _ := params.Lookup("params")
		return ejson.Bool(true), server.EmitEvent(ctx, name, room, value)
	}, runtime.MethodOptions{})
	register(server, "room_size", func(_ context.Context, _ *runtime.Client, params ejson.Value) (ejson.Value, error) {
		event, _ := params.Lookup("event")
		name, _ := event.Text()
		channel, _ := params.Lookup("channel")
		room, _ := channel.Text()
		return ejson.Int(int64(server.RoomSize(room, name))), nil
	}, runtime.MethodOptions{})
}

func register(server *runtime.Server, name string, handler runtime.Handler, options runtime.MethodOptions) {
	if err := server.AddMethod(name, handler, options); err != nil {
		log.Fatal(err)
	}
}
