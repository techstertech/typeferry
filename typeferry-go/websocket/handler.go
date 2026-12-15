package websocket

import (
	"context"
	"errors"
	"log"
	"net"
	"net/http"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/coder/websocket"
	"github.com/leonardoventurini/typeferry/typeferry-go/protocol"
	"github.com/leonardoventurini/typeferry/typeferry-go/runtime"
)

const (
	PingInterval         = 25 * time.Second
	defaultWSRateMax     = 120
	defaultWSRateWin     = time.Minute
	maxConcurrentRPCs    = 64
	workerIdleTimeout    = 5 * time.Second
	outboundQueueSize    = 256
	socketWriteTimeout   = 5 * time.Second
	watchdogTickInterval = 500 * time.Millisecond
)

var monotonicStart = time.Now()

func monotonicNowNano() int64 {
	// Adding 1 ensures active writes are always distinguishable from 0.
	return int64(time.Since(monotonicStart)) + 1
}

type Options struct {
	// Origins is unrestricted when nil; a non-nil empty slice denies named origins.
	Origins []string
	// AllowOriginless admits missing Origin headers only for this WebSocket handler.
	AllowOriginless bool
	// DisableQueryToken ignores ?token= query parameter authentication when true.
	DisableQueryToken bool
	Authenticate      HandshakeAuthenticator
	MaxMessageBytes   int64
	DisableRateLimit  bool
	RateLimitMax      int
	RateLimitWindow   time.Duration
}

type Handler struct {
	server       *runtime.Server
	options      Options
	origins      map[string]struct{}
	mu           sync.Mutex
	sockets      map[*connectionSocket]struct{}
	watchdogStop chan struct{}
	watchdogDone chan struct{}
	closed       bool
	active       sync.WaitGroup
	closeOnce    sync.Once
	closeErr     error
}

func New(server *runtime.Server, options Options) *Handler {
	if options.Origins == nil && isProductionEnv() {
		log.Printf("[TypeFerry] WebSocket transport started without an origins allowlist in production")
	}
	var origins map[string]struct{}
	if options.Origins != nil {
		origins = make(map[string]struct{}, len(options.Origins))
	}
	for _, origin := range options.Origins {
		origins[origin] = struct{}{}
	}
	return &Handler{server: server, options: options, origins: origins, sockets: make(map[*connectionSocket]struct{})}
}

func (handler *Handler) registerSocketLocked(socket *connectionSocket) {
	handler.sockets[socket] = struct{}{}
	if handler.watchdogStop == nil {
		stop := make(chan struct{})
		done := make(chan struct{})
		handler.watchdogStop = stop
		handler.watchdogDone = done
		go handler.runWriteWatchdog(stop, done)
	}
}

func (handler *Handler) unregisterSocket(socket *connectionSocket) {
	handler.mu.Lock()
	delete(handler.sockets, socket)
	var done chan struct{}
	if len(handler.sockets) == 0 && handler.watchdogStop != nil {
		close(handler.watchdogStop)
		handler.watchdogStop = nil
		done = handler.watchdogDone
		handler.watchdogDone = nil
	}
	handler.mu.Unlock()
	if done != nil {
		<-done
	}
}

func (handler *Handler) runWriteWatchdog(stop <-chan struct{}, done chan<- struct{}) {
	defer close(done)
	ticker := time.NewTicker(watchdogTickInterval)
	defer ticker.Stop()
	for {
		select {
		case <-stop:
			return
		case <-ticker.C:
			handler.sweepStalledWrites(monotonicNowNano())
		}
	}
}

func (handler *Handler) sweepStalledWrites(nowNano int64) {
	deadline := int64(socketWriteTimeout)

	handler.mu.Lock()
	var stalled []*connectionSocket
	for socket := range handler.sockets {
		since := socket.writingSince.Load()
		if since != 0 && nowNano-since >= deadline {
			stalled = append(stalled, socket)
		}
	}
	handler.mu.Unlock()

	for _, socket := range stalled {
		socket.closeNoWait()
	}
}

func (handler *Handler) ServeHTTP(response http.ResponseWriter, request *http.Request) {
	if request.URL.Path != protocol.WebSocketPath {
		http.NotFound(response, request)
		return
	}
	if request.Method != http.MethodGet {
		response.Header().Set("Allow", http.MethodGet)
		http.Error(response, "Method Not Allowed", http.StatusMethodNotAllowed)
		return
	}
	originValues := request.Header.Values("Origin")
	if len(originValues) > 1 {
		http.Error(response, "Forbidden", http.StatusForbidden)
		return
	}
	originPresent := len(originValues) == 1
	origin := ""
	if originPresent {
		origin = originValues[0]
	}
	if handler.origins != nil {
		_, allowed := handler.origins[origin]
		if !originPresent {
			allowed = handler.options.AllowOriginless
		} else if origin == "" {
			allowed = false
		}
		if !allowed {
			http.Error(response, "Forbidden", http.StatusForbidden)
			return
		}
	}
	handler.mu.Lock()
	if handler.closed {
		handler.mu.Unlock()
		http.Error(response, "Service Unavailable", http.StatusServiceUnavailable)
		return
	}
	handler.active.Add(1)
	handler.mu.Unlock()
	defer handler.active.Done()

	connection, err := websocket.Accept(response, request, &websocket.AcceptOptions{InsecureSkipVerify: true})
	if err != nil {
		return
	}
	limit := handler.options.MaxMessageBytes
	if limit <= 0 {
		limit = 1 << 20
	}
	connection.SetReadLimit(limit)
	ctx, cancel := context.WithCancel(request.Context())
	socket := newConnectionSocket(ctx, connection, cancel)
	stopCtxClose := context.AfterFunc(ctx, socket.closeNoWait)

	handler.mu.Lock()
	if handler.closed {
		handler.mu.Unlock()
		stopCtxClose()
		_ = socket.Close()
		return
	}
	handler.registerSocketLocked(socket)
	handler.mu.Unlock()
	defer handler.unregisterSocket(socket)

	query := make(map[string]string)
	for name, values := range request.URL.Query() {
		if len(values) > 0 {
			query[name] = values[0]
		}
	}
	headers := make(map[string]string)
	for name, values := range request.Header {
		if len(values) > 0 {
			lower := strings.ToLower(name)
			if lower == "cookie" {
				headers[lower] = strings.Join(values, "; ")
			} else {
				headers[lower] = values[0]
			}
		}
	}
	dispatcher := NewDispatcher(handler.server, socket, query, handler.options.Authenticate)
	if handler.options.DisableQueryToken {
		dispatcher.SetDisableQueryToken(true)
	}
	if !handler.options.DisableRateLimit {
		rateMax := handler.options.RateLimitMax
		if rateMax <= 0 {
			rateMax = defaultWSRateMax
		}
		window := handler.options.RateLimitWindow
		if window <= 0 {
			window = defaultWSRateWin
		}
		dispatcher.SetRateLimit(rateMax, window)
	}
	dispatcher.SetHandshake(Handshake{Path: request.URL.Path, Headers: headers, Query: query})
	dispatcher.Client().SetRequestMetadata(headers, request.RemoteAddr, request.UserAgent())

	// Pool bounded workers per connection with idle shrinking to avoid retaining
	// goroutines across long-lived idle connections.
	rpcSlots := make(chan struct{}, maxConcurrentRPCs)
	workerCh := make(chan func())
	workerStop := make(chan struct{})
	workerExited := make(chan struct{}, 1)
	var workers sync.WaitGroup
	var workerMu sync.Mutex
	activeWorkers := 0

	runPooled := func(fn func()) {
		defer func() { <-rpcSlots }()
		fn()
	}

	spawnWorker := func(initial func()) {
		workers.Add(1)
		go func() {
			defer workers.Done()
			runPooled(initial)
			idleTimer := time.NewTimer(workerIdleTimeout)
			defer idleTimer.Stop()
			for {
				select {
				case next := <-workerCh:
					if !idleTimer.Stop() {
						select {
						case <-idleTimer.C:
						default:
						}
					}
					runPooled(next)
					idleTimer.Reset(workerIdleTimeout)
				case <-idleTimer.C:
					workerMu.Lock()
					select {
					case next := <-workerCh:
						workerMu.Unlock()
						runPooled(next)
						idleTimer.Reset(workerIdleTimeout)
					default:
						activeWorkers--
						select {
						case workerExited <- struct{}{}:
						default:
						}
						workerMu.Unlock()
						return
					}
				case <-workerStop:
					return
				}
			}
		}()
	}

	dispatchWork := func(work func(), reject func()) {
		select {
		case rpcSlots <- struct{}{}:
		default:
			if reject != nil {
				reject()
			}
			return
		}
		if ctx.Err() != nil {
			<-rpcSlots
			return
		}
		// Hand off directly to an already-waiting idle worker without buffering.
		select {
		case workerCh <- work:
			return
		default:
		}
		for {
			workerMu.Lock()
			if activeWorkers < maxConcurrentRPCs {
				activeWorkers++
				workerMu.Unlock()
				spawnWorker(work)
				return
			}
			workerMu.Unlock()

			select {
			case workerCh <- work:
				return
			case <-workerExited:
			case <-ctx.Done():
				<-rpcSlots
				return
			case <-workerStop:
				<-rpcSlots
				return
			}
		}
	}

	openReady := make(chan struct{})
	var opened atomic.Bool
	readDone := make(chan struct{})
	go func() {
		defer close(readDone)
		defer socket.Close()
		for {
			kind, data, readErr := connection.Read(socket.ioCtx)
			if readErr != nil {
				return
			}
			if kind != websocket.MessageText {
				_ = dispatcher.allowNonTextFrame()
				continue
			}
			if !opened.Load() {
				select {
				case <-openReady:
				case <-ctx.Done():
					return
				}
			}
			if ctx.Err() != nil {
				return
			}
			if work, reject := dispatcher.prepareCall(ctx, string(data)); work != nil {
				dispatchWork(work, reject)
			}
		}
	}()

	var pingDone chan struct{}
	defer func() {
		_ = socket.Close()
		<-readDone
		close(workerStop)
		workers.Wait()
		if pingDone != nil {
			<-pingDone
		}
		stopCtxClose()
		dispatcher.Close()
	}()

	if err := dispatcher.Open(ctx); err != nil || ctx.Err() != nil {
		return
	}
	opened.Store(true)
	close(openReady)

	pingDone = make(chan struct{})
	go func() {
		defer close(pingDone)
		handler.pingLoop(ctx, dispatcher)
	}()

	<-readDone
}

func isProductionEnv() bool {
	for _, key := range []string{"TYPEFERRY_ENV", "NODE_ENV", "GO_ENV"} {
		if os.Getenv(key) == "production" {
			return true
		}
	}
	return false
}

func (handler *Handler) pingLoop(ctx context.Context, dispatcher *Dispatcher) {
	ticker := time.NewTicker(PingInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-ticker.C:
			if dispatcher.pendingPing.Swap(true) {
				_ = dispatcher.socket.Close()
				return
			}
			if err := dispatcher.socket.SendText(ctx, `{"t":"ping"}`); err != nil {
				_ = dispatcher.socket.Close()
				return
			}
		}
	}
}

// Close stops admission, cancels every upgraded connection and joins its
// authentication, active methods, reader and heartbeat before returning.
// Concurrent closers join the same retirement. Application callbacks must
// observe context cancellation and return; call Close outside those callbacks.
func (handler *Handler) Close() error {
	handler.closeOnce.Do(func() {
		handler.mu.Lock()
		handler.closed = true
		sockets := make([]*connectionSocket, 0, len(handler.sockets))
		for socket := range handler.sockets {
			sockets = append(sockets, socket)
		}
		if handler.watchdogStop != nil {
			close(handler.watchdogStop)
			handler.watchdogStop = nil
		}
		watchdogDone := handler.watchdogDone
		handler.watchdogDone = nil
		handler.mu.Unlock()

		for _, socket := range sockets {
			handler.closeErr = errors.Join(handler.closeErr, socket.Close())
		}
		if watchdogDone != nil {
			<-watchdogDone
		}
		// Add happens under the same admission lock before upgrade; an upgrade
		// already in progress also observes closed and retires before this join.
		handler.active.Wait()
	})
	return handler.closeErr
}

type connectionSocket struct {
	connection   *websocket.Conn
	ioCtx        context.Context
	outbound     chan []byte
	closed       chan struct{}
	writerDone   chan struct{}
	once         sync.Once
	cancel       context.CancelFunc
	closeErr     error
	writingSince atomic.Int64
}

func newConnectionSocket(ctx context.Context, connection *websocket.Conn, cancel context.CancelFunc) *connectionSocket {
	socket := &connectionSocket{
		connection: connection,
		ioCtx:      context.WithoutCancel(ctx),
		outbound:   make(chan []byte, outboundQueueSize),
		closed:     make(chan struct{}),
		writerDone: make(chan struct{}),
		cancel:     cancel,
	}
	go socket.writeLoop()
	return socket
}

func (socket *connectionSocket) writeLoop() {
	defer close(socket.writerDone)
	for {
		select {
		case <-socket.closed:
			return
		default:
		}
		select {
		case <-socket.closed:
			return
		case payload := <-socket.outbound:
			socket.writingSince.Store(monotonicNowNano())
			err := socket.connection.Write(socket.ioCtx, websocket.MessageText, payload)
			socket.writingSince.Store(0)
			if err != nil {
				socket.closeNoWait()
				return
			}
		}
	}
}

func (socket *connectionSocket) SendText(ctx context.Context, message string) error {
	return socket.SendTextBytes(ctx, []byte(message))
}

func (socket *connectionSocket) SendTextBytes(ctx context.Context, payload []byte) error {
	select {
	case <-socket.closed:
		return net.ErrClosed
	case <-ctx.Done():
		return ctx.Err()
	default:
	}
	select {
	case <-socket.closed:
		return net.ErrClosed
	case <-ctx.Done():
		return ctx.Err()
	case socket.outbound <- payload:
		return nil
	default:
		socket.closeNoWait()
		return errors.New("websocket outbound queue full")
	}
}

func (socket *connectionSocket) closeNoWait() {
	socket.once.Do(func() {
		close(socket.closed)
		socket.cancel()
		socket.closeErr = socket.connection.CloseNow()
	})
}

func (socket *connectionSocket) Close() error {
	socket.closeNoWait()
	<-socket.writerDone
	return socket.closeErr
}
