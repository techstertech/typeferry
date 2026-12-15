// Package websocket adapts TypeFerry's transport-neutral runtime to text frames.
package websocket

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"regexp"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/leonardoventurini/typeferry/typeferry-go/ejson"
	authidentity "github.com/leonardoventurini/typeferry/typeferry-go/internal/identity"
	"github.com/leonardoventurini/typeferry/typeferry-go/protocol"
	"github.com/leonardoventurini/typeferry/typeferry-go/runtime"
)

const AuthenticationTimeout = 5 * time.Second

var validID = regexp.MustCompile(`^[a-zA-Z0-9-]{1,64}$`)

type Handshake struct {
	Path    string
	Headers map[string]string
	Query   map[string]string
}

type HandshakeAuthenticator func(context.Context, *runtime.Client, Handshake) (ejson.Value, error)

// Dispatcher owns one connection's protocol state. The socket must serialize
// concurrent writes; the HTTP adapter provides that guarantee.
type Dispatcher struct {
	server            *runtime.Server
	socket            runtime.Socket
	client            *runtime.Client
	query             map[string]string
	handshake         Handshake
	auth              HandshakeAuthenticator
	disableQueryToken bool
	pendingPing       atomic.Bool
	limit             *rateLimiter
	authTimeout       time.Duration

	lifecycle sync.Mutex
	closing   bool
	lifetime  context.Context
	cancel    context.CancelFunc
	callbacks sync.WaitGroup
	closeOnce sync.Once
}

type rateLimiter struct {
	mu       sync.Mutex
	capacity float64
	tokens   float64
	interval time.Duration
	last     time.Time
}

func (limit *rateLimiter) take() bool {
	limit.mu.Lock()
	defer limit.mu.Unlock()
	now := time.Now()
	limit.tokens += now.Sub(limit.last).Seconds() / limit.interval.Seconds() * limit.capacity
	if limit.tokens > limit.capacity {
		limit.tokens = limit.capacity
	}
	limit.last = now
	if limit.tokens < 1 {
		return false
	}
	limit.tokens--
	return true
}

func (dispatcher *Dispatcher) SetRateLimit(max int, interval time.Duration) {
	if max > 0 && interval > 0 {
		dispatcher.limit = &rateLimiter{capacity: float64(max), tokens: float64(max), interval: interval, last: time.Now()}
	}
}

func NewDispatcher(server *runtime.Server, socket runtime.Socket, query map[string]string, auth HandshakeAuthenticator) *Dispatcher {
	id := query["uuid"]
	if !validID.MatchString(id) {
		id = ""
	}
	client := runtime.NewClient(id)
	client.SetSocket(socket)
	client.SetMeta(parseMeta(query["meta"]))
	lifetime, cancel := context.WithCancel(context.Background())
	return &Dispatcher{server: server, socket: socket, client: client, query: query, auth: auth, authTimeout: AuthenticationTimeout, lifetime: lifetime, cancel: cancel}
}

func (dispatcher *Dispatcher) Client() *runtime.Client { return dispatcher.client }

func (dispatcher *Dispatcher) SetHandshake(handshake Handshake) {
	dispatcher.handshake = handshake
}

func (dispatcher *Dispatcher) SetDisableQueryToken(disable bool) {
	dispatcher.disableQueryToken = disable
}

func (dispatcher *Dispatcher) Open(ctx context.Context) error {
	dispatcher.lifecycle.Lock()
	if dispatcher.closing {
		dispatcher.lifecycle.Unlock()
		return net.ErrClosed
	}
	dispatcher.server.AddWebSocketClient(dispatcher.client)
	token := ""
	if !dispatcher.disableQueryToken {
		token = dispatcher.query["token"]
	}
	if dispatcher.auth == nil && (!dispatcher.server.HasAuth() || token == "") {
		dispatcher.lifecycle.Unlock()
		return dispatcher.send(ctx, ejson.Field{Key: "t", Value: ejson.String(protocol.MessageAuth)}, ejson.Field{Key: "authenticated", Value: ejson.Bool(false)})
	}
	// Register callback ownership before Close can start waiting. The timeout
	// decides authentication; retirement still joins the callback's cleanup.
	dispatcher.callbacks.Add(1)
	dispatcher.lifecycle.Unlock()

	authCtx, cancel := context.WithTimeout(ctx, dispatcher.authTimeout)
	defer cancel()
	stop := context.AfterFunc(dispatcher.lifetime, cancel)
	defer stop()
	type authResult struct {
		identity ejson.Value
		err      error
	}
	result := make(chan authResult, 1)
	go func() {
		defer dispatcher.callbacks.Done()
		value := authResult{identity: ejson.Null()}
		defer func() {
			if recover() != nil {
				value = authResult{identity: ejson.Null(), err: errors.New("authentication callback panicked")}
			}
			result <- value
		}()
		if dispatcher.auth != nil {
			value.identity, value.err = dispatcher.auth(authCtx, dispatcher.client, dispatcher.handshake)
			return
		}
		value.identity, value.err = dispatcher.server.AuthenticateValue(authCtx, dispatcher.client, ejson.Object(ejson.Field{Key: "token", Value: ejson.String(token)}))
	}()
	select {
	case <-authCtx.Done():
		dispatcher.lifecycle.Lock()
		dispatcher.client.SetAuthenticated(false)
		dispatcher.client.SetContext(ejson.Null())
		dispatcher.lifecycle.Unlock()
	case auth := <-result:
		dispatcher.lifecycle.Lock()
		if !dispatcher.closing && auth.err == nil && authCtx.Err() == nil {
			acceptIdentity(dispatcher.client, auth.identity)
			dispatcher.server.RefreshClientPresence(dispatcher.client)
		} else {
			dispatcher.client.SetAuthenticated(false)
			dispatcher.client.SetContext(ejson.Null())
		}
		dispatcher.lifecycle.Unlock()
	}
	return dispatcher.send(ctx, ejson.Field{Key: "t", Value: ejson.String(protocol.MessageAuth)}, ejson.Field{Key: "authenticated", Value: ejson.Bool(dispatcher.client.Authenticated())})
}

func acceptIdentity(client *runtime.Client, identity ejson.Value) {
	accepted := authidentity.Accepted(identity)
	client.SetAuthenticated(accepted)
	if accepted {
		client.SetContext(identity)
	} else {
		client.SetContext(ejson.Null())
	}
}

// Receive processes one frame synchronously for application-owned dispatchers.
// The HTTP adapter admits frames in read order, then runs returned RPC work
// concurrently so a long method cannot block a following cancellation call.
func (dispatcher *Dispatcher) Receive(ctx context.Context, text string) {
	if work := dispatcher.prepare(ctx, text); work != nil {
		work()
	}
}

// prepare keeps parsing, heartbeat and rate admission in incoming frame order.
// Only the application call and its correlated response run asynchronously.
func (dispatcher *Dispatcher) prepare(ctx context.Context, text string) func() {
	work, _ := dispatcher.prepareCall(ctx, text)
	return work
}

func (dispatcher *Dispatcher) allowNonTextFrame() bool {
	if dispatcher.limit == nil {
		return true
	}
	return dispatcher.limit.take()
}

func (dispatcher *Dispatcher) prepareCall(ctx context.Context, text string) (func(), func()) {
	if isTinyPongFrame(text) {
		dispatcher.pendingPing.Store(false)
		return nil, nil
	}
	if dispatcher.limit != nil && !dispatcher.limit.take() {
		if id, ok := extractRateLimitedRPCID(text); ok {
			dispatcher.sendFailure(ctx, id, protocol.ErrorRateLimit)
		}
		return nil, nil
	}
	frame, err := dispatcher.server.Codec().Parse(text)
	if err != nil || frame.Kind() != ejson.KindObject {
		return nil, nil
	}
	kind, _ := fieldText(frame, "t")
	switch kind {
	case protocol.MessagePing:
		_ = dispatcher.send(ctx, ejson.Field{Key: "t", Value: ejson.String(protocol.MessagePong)})
	case protocol.MessagePong:
		dispatcher.pendingPing.Store(false)
	case protocol.MessageRPC, protocol.MessageRPCVoid:
		var id string
		if kind == protocol.MessageRPC {
			var idOK bool
			id, idOK = fieldText(frame, "id")
			if !idOK || id == "" {
				return nil, nil
			}
		}
		method, methodOK := fieldText(frame, "method")
		if !methodOK || method == "" {
			if kind == protocol.MessageRPC {
				dispatcher.sendFailure(ctx, id, protocol.ErrorInvalidRequest)
			}
			return nil, nil
		}
		params, ok := frame.Lookup("params")
		if !ok {
			params = ejson.Null()
		}
		reject := func() {
			if kind == protocol.MessageRPC {
				dispatcher.sendFailure(ctx, id, protocol.ErrorRateLimit)
			}
		}
		return func() {
			// Recovery belongs to the protocol task, including middleware and
			// validation hooks. Never expose the recovered application value.
			defer func() {
				if recover() != nil && kind == protocol.MessageRPC {
					dispatcher.sendFailure(ctx, id, protocol.ErrorInternal)
				}
			}()
			result, callError := dispatcher.server.Call(ctx, method, params, dispatcher.client)
			if kind == protocol.MessageRPCVoid {
				return
			}
			fields := []ejson.Field{{Key: "t", Value: ejson.String(protocol.MessageRPCResponse)}, {Key: "id", Value: ejson.String(id)}}
			if callError == nil {
				fields = append(fields, ejson.Field{Key: "result", Value: result})
			} else {
				message := protocol.ErrorInternal
				var public runtime.PublicError
				var validation *runtime.SchemaValidationError
				switch {
				case errors.As(callError, &validation):
					message = validation.Error()
				case errors.As(callError, &public):
					message = public.Error()
				}
				fields = append(fields, ejson.Field{Key: "error", Value: ejson.String(message)})
				if validation != nil {
					values := make([]ejson.Value, len(validation.Errors()))
					for index, issue := range validation.Errors() {
						values[index] = ejson.String(issue)
					}
					fields = append(fields, ejson.Field{Key: "errors", Value: ejson.Array(values...)})
				}
			}
			_ = dispatcher.send(ctx, fields...)
		}, reject
	}
	return nil, nil
}

func isTinyPongFrame(text string) bool {
	if len(text) > 64 {
		return false
	}
	trimmed := strings.TrimSpace(text)
	if trimmed == `{"t":"pong"}` {
		return true
	}
	var payload map[string]any
	if err := json.Unmarshal([]byte(trimmed), &payload); err != nil {
		return false
	}
	tVal, ok := payload["t"].(string)
	return ok && tVal == protocol.MessagePong && len(payload) == 1
}

// extractRateLimitedRPCID reads top-level "t" and "id" using a streaming JSON
// decoder without building an EJSON AST or decoding nested "params" values.
func extractRateLimitedRPCID(text string) (string, bool) {
	dec := json.NewDecoder(strings.NewReader(text))
	tok, err := dec.Token()
	if err != nil {
		return "", false
	}
	if delim, ok := tok.(json.Delim); !ok || delim != '{' {
		return "", false
	}
	var msgType, id string
	for dec.More() {
		keyTok, err := dec.Token()
		if err != nil {
			return "", false
		}
		key, ok := keyTok.(string)
		if !ok {
			return "", false
		}
		switch key {
		case "t":
			valTok, err := dec.Token()
			if err != nil {
				return "", false
			}
			msgType, _ = valTok.(string)
		case "id":
			valTok, err := dec.Token()
			if err != nil {
				return "", false
			}
			id, _ = valTok.(string)
		default:
			if err := skipJSONTokenValue(dec); err != nil {
				return "", false
			}
		}
		if msgType == protocol.MessageRPC && id != "" {
			return id, true
		}
	}
	return id, msgType == protocol.MessageRPC && id != ""
}

func skipJSONTokenValue(dec *json.Decoder) error {
	tok, err := dec.Token()
	if err != nil {
		return err
	}
	if _, ok := tok.(json.Delim); !ok {
		return nil
	}
	depth := 1
	for depth > 0 {
		next, err := dec.Token()
		if err != nil {
			return err
		}
		if d, ok := next.(json.Delim); ok {
			switch d {
			case '{', '[':
				depth++
			case '}', ']':
				depth--
			}
		}
	}
	_ = io.EOF
	return nil
}

func (dispatcher *Dispatcher) sendFailure(ctx context.Context, id, message string) {
	_ = dispatcher.send(ctx,
		ejson.Field{Key: "t", Value: ejson.String(protocol.MessageRPCResponse)},
		ejson.Field{Key: "id", Value: ejson.String(id)},
		ejson.Field{Key: "error", Value: ejson.String(message)},
	)
}

func fieldText(value ejson.Value, name string) (string, bool) {
	field, ok := value.Lookup(name)
	if !ok {
		return "", false
	}
	return field.Text()
}

func (dispatcher *Dispatcher) send(ctx context.Context, fields ...ejson.Field) error {
	frame, err := dispatcher.server.Codec().Stringify(ejson.Object(fields...), false)
	if err != nil {
		return err
	}
	return dispatcher.socket.SendText(ctx, frame)
}

// Close cancels and joins authentication callbacks before removing the client.
// Callbacks must observe their context and return; Close cannot forcibly stop
// application Go code and must be called outside a callback it owns.
func (dispatcher *Dispatcher) Close() {
	dispatcher.closeOnce.Do(func() {
		dispatcher.lifecycle.Lock()
		dispatcher.closing = true
		dispatcher.client.SetAuthenticated(false)
		dispatcher.client.SetContext(ejson.Null())
		dispatcher.lifecycle.Unlock()

		dispatcher.cancel()
		_ = dispatcher.socket.Close()
		dispatcher.callbacks.Wait()
		dispatcher.server.DeleteClient(dispatcher.client)
	})
}
