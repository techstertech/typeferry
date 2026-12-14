// Command typeferry-bench-server runs an isolated TypeFerry Go server driven over
// newline-delimited JSON on stdin/stdout for cross-runtime benchmarking and pprof
// CPU profiling.
package main

import (
	"bufio"
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"math"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"runtime"
	"runtime/pprof"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/leonardoventurini/typeferry/typeferry-go/auth"
	"github.com/leonardoventurini/typeferry/typeferry-go/ejson"
	"github.com/leonardoventurini/typeferry/typeferry-go/httptransport"
	"github.com/leonardoventurini/typeferry/typeferry-go/protocol"
	tf "github.com/leonardoventurini/typeferry/typeferry-go/runtime"
	"github.com/leonardoventurini/typeferry/typeferry-go/websocket"
)

const (
	benchUserID           = "bench-user-1"
	benchUserEmail        = "bench@example.test"
	crudPoolSize          = 1000
	largeRecordCount      = 50
	largeSignatureBytes   = 256
	rateLimitMax          = 10_000_000
	authExpiry            = 60 * time.Minute
	refreshExpiry         = 24 * time.Hour
	cacheMaxAge           = 60 * time.Second
	maxConcurrentWSRPCs   = 64
	shutdownTimeout       = 5 * time.Second
	methodEcho            = "bench.echo"
	methodCrudUpdate      = "bench.crudUpdate"
	methodLargeEJSON      = "bench.largeEjson"
	methodCachedRead      = "bench.cachedRead"
	methodVoidTrack       = "bench.voidTrack"
	methodVoidBarrier     = "bench.voidBarrier"
	eventFanout           = "bench.fanout"
	methodFanoutBroadcast = "bench.fanoutBroadcast"
	defaultFanoutChannel  = "bench-room"
	fanoutMediumEntries   = 12
)

type ipcRequest struct {
	ID          string `json:"id"`
	Type        string `json:"type"`
	Mode        string `json:"mode,omitempty"`
	ScenarioID  string `json:"scenarioId,omitempty"`
	ProfilePath string `json:"profilePath,omitempty"`
}

type ipcResponse struct {
	ID    string `json:"id"`
	OK    bool   `json:"ok"`
	Type  string `json:"type,omitempty"`
	Data  any    `json:"data,omitempty"`
	Error string `json:"error,omitempty"`
}

type readyInfo struct {
	Port      int    `json:"port"`
	AuthToken string `json:"authToken"`
	UserID    string `json:"userId"`
}

type resourceDelta struct {
	CPUUserMs          float64 `json:"cpuUserMs"`
	CPUSystemMs        float64 `json:"cpuSystemMs"`
	RSSDeltaBytes      int64   `json:"rssDeltaBytes"`
	HeapUsedDeltaBytes int64   `json:"heapUsedDeltaBytes"`
	RSSEndBytes        uint64  `json:"rssEndBytes"`
	HeapUsedEndBytes   uint64  `json:"heapUsedEndBytes"`
}

type microPhaseResult struct {
	ID           string  `json:"id"`
	Label        string  `json:"label"`
	Iterations   int     `json:"iterations"`
	TotalMs      float64 `json:"totalMs"`
	UsPerOp      float64 `json:"usPerOp"`
	OpsPerSec    float64 `json:"opsPerSec"`
	PayloadBytes int     `json:"payloadBytes"`
}

type profileStub struct {
	Role        string `json:"role"`
	ProfilePath string `json:"profilePath"`
}

type cpuMemSnapshot struct {
	userMs   float64
	systemMs float64
	sysBytes uint64
	heapUsed uint64
}

type storedCrudRecord struct {
	id       string
	title    string
	count    int64
	tags     []string
	active   bool
	revision int64
}

type benchHarness struct {
	server        *tf.Server
	authConfig    auth.Config
	authToken     string
	httpServer    *http.Server
	wsHandler     *websocket.Handler
	listener      net.Listener
	crudMu        sync.Mutex
	crudStore     map[string]storedCrudRecord
	voidProcessed atomic.Int64
	largeTemplate ejson.Value
	snapStart     *cpuMemSnapshot
	profBuf       *bytes.Buffer
	profActive    bool
	repoRoot      string
}

func newBenchHarness(repoRoot string) (*benchHarness, error) {
	secret := make([]byte, 32)
	if _, err := rand.Read(secret); err != nil {
		return nil, fmt.Errorf("generate ephemeral secret: %w", err)
	}

	authCfg := auth.Config{
		Secret:             secret,
		Algorithm:          auth.HS256,
		AccessTokenExpiry:  authExpiry,
		RefreshTokenExpiry: refreshExpiry,
	}

	now := time.Now().Unix()
	token, err := auth.SignAccessToken(auth.AccessTokenPayload{
		UserID:    benchUserID,
		SessionID: "bench-session-1",
		IssuedAt:  now,
		ExpiresAt: now + int64(authExpiry.Seconds()),
	}, authCfg)
	if err != nil {
		return nil, fmt.Errorf("sign access token: %w", err)
	}

	server := tf.NewServer()
	h := &benchHarness{
		server:        server,
		authConfig:    authCfg,
		authToken:     token,
		crudStore:     make(map[string]storedCrudRecord),
		largeTemplate: buildLargeEJSONPayload(0, 2026),
		repoRoot:      repoRoot,
	}

	if err := h.registerMethods(); err != nil {
		return nil, err
	}
	return h, nil
}

func (h *benchHarness) registerMethods() error {
	if err := h.server.SetAuth(
		func(_ context.Context, _ *tf.Client, input ejson.Value) (ejson.Value, error) {
			tokenVal, ok := input.Lookup("token")
			if !ok {
				return ejson.Bool(false), nil
			}
			tokenStr, ok := tokenVal.Text()
			if !ok || tokenStr == "" {
				return ejson.Bool(false), nil
			}
			claims, err := auth.VerifyAccessToken(tokenStr, h.authConfig, time.Now())
			if err != nil {
				return ejson.Bool(false), nil
			}
			return ejson.Object(
				ejson.Field{
					Key: "user",
					Value: ejson.Object(
						ejson.Field{Key: "_id", Value: ejson.String(claims.UserID)},
						ejson.Field{Key: "email", Value: ejson.String(benchUserEmail)},
					),
				},
			), nil
		},
		func(_ context.Context, _ *tf.Client, _ ejson.Value) (ejson.Value, error) {
			return ejson.Object(ejson.Field{Key: "token", Value: ejson.String(h.authToken)}), nil
		},
	); err != nil {
		return err
	}

	if err := h.server.AddMethod(methodEcho, func(_ context.Context, _ *tf.Client, params ejson.Value) (ejson.Value, error) {
		seq, _ := params.Lookup("seq")
		msg, _ := params.Lookup("msg")
		return ejson.Object(
			ejson.Field{Key: "ok", Value: ejson.Bool(true)},
			ejson.Field{Key: "seq", Value: seq},
			ejson.Field{Key: "echo", Value: msg},
		), nil
	}, tf.MethodOptions{}); err != nil {
		return err
	}

	if err := h.server.AddMethod(methodCrudUpdate, func(_ context.Context, _ *tf.Client, params ejson.Value) (ejson.Value, error) {
		idVal, _ := params.Lookup("id")
		idStr, _ := idVal.Text()
		titleVal, _ := params.Lookup("title")
		titleStr, _ := titleVal.Text()
		countVal, _ := params.Lookup("count")
		countInt, ok := countVal.Integer()
		if !ok {
			num, _ := countVal.Number()
			countInt = int64(num)
		}
		tagsVal, _ := params.Lookup("tags")
		tagItems := tagsVal.Items()
		tags := make([]string, len(tagItems))
		tagEJSON := make([]ejson.Value, len(tagItems))
		for i, item := range tagItems {
			text, _ := item.Text()
			tags[i] = text
			tagEJSON[i] = ejson.String(text)
		}
		activeVal, _ := params.Lookup("active")
		active, _ := activeVal.Boolean()

		h.crudMu.Lock()
		existing := h.crudStore[idStr]
		nextRevision := existing.revision + 1
		h.crudStore[idStr] = storedCrudRecord{
			id:       idStr,
			title:    titleStr,
			count:    countInt + 1,
			tags:     tags,
			active:   active,
			revision: nextRevision,
		}
		h.crudMu.Unlock()

		return ejson.Object(
			ejson.Field{Key: "id", Value: ejson.String(idStr)},
			ejson.Field{Key: "title", Value: ejson.String(titleStr)},
			ejson.Field{Key: "count", Value: ejson.Int(countInt + 1)},
			ejson.Field{Key: "tags", Value: ejson.Array(tagEJSON...)},
			ejson.Field{Key: "active", Value: ejson.Bool(active)},
			ejson.Field{Key: "updatedAt", Value: ejson.Date(time.Now().UnixMilli())},
			ejson.Field{Key: "revision", Value: ejson.Int(nextRevision)},
		), nil
	}, tf.MethodOptions{
		Protected:  true,
		Validate:   validateCrudParams,
		Middleware: []tf.Middleware{stampMiddleware, tagNormalizeMiddleware},
	}); err != nil {
		return err
	}

	if err := h.server.AddMethod(methodLargeEJSON, func(_ context.Context, _ *tf.Client, params ejson.Value) (ejson.Value, error) {
		fields := h.largeTemplate.Fields()
		echoBatch := ejson.String("batch-0")
		if batchVal, found := params.Lookup("batchId"); found {
			echoBatch = batchVal
		}
		fields = append(fields, ejson.Field{Key: "echoBatchId", Value: echoBatch})
		return ejson.Object(fields...), nil
	}, tf.MethodOptions{}); err != nil {
		return err
	}

	if err := h.server.AddMethod(methodCachedRead, func(_ context.Context, _ *tf.Client, params ejson.Value) (ejson.Value, error) {
		keyVal, _ := params.Lookup("key")
		keyStr, _ := keyVal.Text()
		bucketVal, _ := params.Lookup("bucket")
		bucketInt, ok := bucketVal.Integer()
		if !ok {
			num, _ := bucketVal.Number()
			bucketInt = int64(num)
		}
		computed := bucketInt*31 + int64(len(keyStr))
		return ejson.Object(
			ejson.Field{Key: "key", Value: ejson.String(keyStr)},
			ejson.Field{Key: "bucket", Value: ejson.Int(bucketInt)},
			ejson.Field{Key: "computed", Value: ejson.Int(computed)},
		), nil
	}, tf.MethodOptions{
		Cache:  true,
		MaxAge: cacheMaxAge,
	}); err != nil {
		return err
	}

	if err := h.server.AddMethod(methodVoidTrack, func(_ context.Context, _ *tf.Client, _ ejson.Value) (ejson.Value, error) {
		h.voidProcessed.Add(1)
		return ejson.Null(), nil
	}, tf.MethodOptions{}); err != nil {
		return err
	}

	if err := h.server.AddMethod(methodVoidBarrier, func(_ context.Context, _ *tf.Client, _ ejson.Value) (ejson.Value, error) {
		return ejson.Object(
			ejson.Field{Key: "voidProcessedCount", Value: ejson.Int(h.voidProcessed.Load())},
		), nil
	}, tf.MethodOptions{}); err != nil {
		return err
	}

	if err := h.server.AddEvent(eventFanout, tf.EventOptions{}); err != nil {
		return err
	}

	if err := h.server.AddMethod(methodFanoutBroadcast, func(ctx context.Context, _ *tf.Client, params ejson.Value) (ejson.Value, error) {
		channelName := defaultFanoutChannel
		if chVal, ok := params.Lookup("channel"); ok {
			if chText, isStr := chVal.Text(); isStr && chText != "" {
				channelName = chText
			}
		}

		var broadcastID int64
		if bidVal, ok := params.Lookup("broadcastId"); ok {
			if bidInt, isInt := bidVal.Integer(); isInt {
				broadcastID = bidInt
			} else if bidNum, isNum := bidVal.Number(); isNum {
				broadcastID = int64(bidNum)
			}
		}

		payloadKind := "small"
		if kindVal, ok := params.Lookup("payloadKind"); ok {
			if kindText, isStr := kindVal.Text(); isStr && kindText != "" {
				payloadKind = kindText
			}
		}

		payload := buildFanoutPayload(broadcastID, payloadKind)
		if emitErr := h.server.EmitEvent(ctx, eventFanout, channelName, payload); emitErr != nil {
			return ejson.Null(), emitErr
		}
		return ejson.Object(
			ejson.Field{Key: "ok", Value: ejson.Bool(true)},
			ejson.Field{Key: "broadcastId", Value: ejson.Int(broadcastID)},
		), nil
	}, tf.MethodOptions{}); err != nil {
		return err
	}

	return nil
}

func validateCrudParams(params ejson.Value) (ejson.Value, []tf.ValidationIssue) {
	if params.Kind() != ejson.KindObject {
		return params, []tf.ValidationIssue{{Path: []string{}, Message: "Expected object"}}
	}
	var issues []tf.ValidationIssue
	idVal, ok := params.Lookup("id")
	if idText, isStr := idVal.Text(); !ok || !isStr || len(idText) == 0 {
		issues = append(issues, tf.ValidationIssue{Path: []string{"id"}, Message: "required"})
	}
	titleVal, ok := params.Lookup("title")
	if titleText, isStr := titleVal.Text(); !ok || !isStr || len(titleText) == 0 {
		issues = append(issues, tf.ValidationIssue{Path: []string{"title"}, Message: "required"})
	}
	countVal, ok := params.Lookup("count")
	if !ok {
		issues = append(issues, tf.ValidationIssue{Path: []string{"count"}, Message: "required"})
	} else if iv, isInt := countVal.Integer(); isInt {
		if iv < 0 {
			issues = append(issues, tf.ValidationIssue{Path: []string{"count"}, Message: "must be >= 0"})
		}
	} else if fv, isNum := countVal.Number(); !isNum || fv < 0 || fv != float64(int64(fv)) {
		issues = append(issues, tf.ValidationIssue{Path: []string{"count"}, Message: "must be non-negative int"})
	}
	tagsVal, ok := params.Lookup("tags")
	if !ok || tagsVal.Kind() != ejson.KindArray || len(tagsVal.Items()) == 0 {
		issues = append(issues, tf.ValidationIssue{Path: []string{"tags"}, Message: "must be non-empty array"})
	} else {
		for idx, item := range tagsVal.Items() {
			if txt, isStr := item.Text(); !isStr || len(txt) == 0 {
				issues = append(issues, tf.ValidationIssue{Path: []string{"tags", fmt.Sprintf("%d", idx)}, Message: "required"})
			}
		}
	}
	activeVal, ok := params.Lookup("active")
	if _, isBool := activeVal.Boolean(); !ok || !isBool {
		issues = append(issues, tf.ValidationIssue{Path: []string{"active"}, Message: "must be boolean"})
	}
	return params, issues
}

func stampMiddleware(_ context.Context, _ *tf.Client, params ejson.Value) (ejson.Value, error) {
	fields := params.Fields()
	for i := range fields {
		if fields[i].Key == "title" {
			if text, ok := fields[i].Value.Text(); ok {
				fields[i].Value = ejson.String(strings.TrimSpace(text))
			}
		}
	}
	return ejson.Object(fields...), nil
}

func tagNormalizeMiddleware(_ context.Context, _ *tf.Client, params ejson.Value) (ejson.Value, error) {
	fields := params.Fields()
	for i := range fields {
		if fields[i].Key == "tags" && fields[i].Value.Kind() == ejson.KindArray {
			items := fields[i].Value.Items()
			out := make([]ejson.Value, len(items))
			for j, item := range items {
				text, _ := item.Text()
				out[j] = ejson.String(strings.ToLower(text))
			}
			fields[i].Value = ejson.Array(out...)
		}
	}
	return ejson.Object(fields...), nil
}

func buildEchoPayload(seq int) ejson.Value {
	return ejson.Object(
		ejson.Field{Key: "seq", Value: ejson.Int(int64(seq))},
		ejson.Field{Key: "msg", Value: ejson.String(fmt.Sprintf("echo-%d", seq%97))},
	)
}

func buildCrudPayload(seq int) ejson.Value {
	recordIdx := seq % crudPoolSize
	return ejson.Object(
		ejson.Field{Key: "id", Value: ejson.String(fmt.Sprintf("record-%d", recordIdx))},
		ejson.Field{Key: "title", Value: ejson.String(fmt.Sprintf("Benchmark Item %d rev %d", recordIdx, seq))},
		ejson.Field{Key: "count", Value: ejson.Int(int64(seq * 7))},
		ejson.Field{Key: "tags", Value: ejson.Array(ejson.String("alpha"), ejson.String("beta"))},
		ejson.Field{Key: "active", Value: ejson.Bool(seq%2 == 0)},
	)
}

func buildLargeEJSONPayload(seq int, _ int) ejson.Value {
	baseMs := time.Date(2026, time.December, 13, 12, 0, 0, 0, time.UTC).UnixMilli()
	signature := make([]byte, largeSignatureBytes)
	for i := range signature {
		signature[i] = byte((i*13 + seq) & 0xff)
	}
	items := make([]ejson.Value, largeRecordCount)
	regions := []string{"us-east", "eu-west", "ap-south"}
	for i := 0; i < largeRecordCount; i++ {
		checksum := make([]byte, 32)
		for j := range checksum {
			checksum[j] = byte((i*17 + j*31 + seq) & 0xff)
		}
		flags := "g"
		if i%2 == 0 {
			flags = "i"
		}
		items[i] = ejson.Object(
			ejson.Field{Key: "id", Value: ejson.String(fmt.Sprintf("item-%d-%d", seq, i))},
			ejson.Field{Key: "index", Value: ejson.Int(int64(i))},
			ejson.Field{Key: "title", Value: ejson.String(fmt.Sprintf("Structured EJSON payload entry #%d for sequence %d with metadata padding", i, seq))},
			ejson.Field{Key: "score", Value: ejson.Float(float64(i*100) + 0.25)},
			ejson.Field{Key: "createdAt", Value: ejson.Date(baseMs + int64((i+seq)*1000))},
			ejson.Field{Key: "checksum", Value: ejson.Binary(checksum)},
			ejson.Field{Key: "pattern", Value: ejson.Regex(fmt.Sprintf("^record-%d-[a-z]+$", i), flags)},
			ejson.Field{
				Key: "attributes",
				Value: ejson.Object(
					ejson.Field{Key: "region", Value: ejson.String(regions[i%3])},
					ejson.Field{Key: "tier", Value: ejson.Int(int64(i % 4))},
					ejson.Field{Key: "verified", Value: ejson.Bool(i%2 == 0)},
					ejson.Field{Key: "note", Value: ejson.String(fmt.Sprintf("deterministic-attribute-%d-%d", i, (i*97)%999))},
				),
			},
		)
	}
	return ejson.Object(
		ejson.Field{Key: "batchId", Value: ejson.String(fmt.Sprintf("batch-%d", seq))},
		ejson.Field{Key: "issuedAt", Value: ejson.Date(baseMs + int64(seq*500))},
		ejson.Field{Key: "signature", Value: ejson.Binary(signature)},
		ejson.Field{Key: "matcher", Value: ejson.Regex(fmt.Sprintf("^batch-%d$", seq%16), "i")},
		ejson.Field{Key: "items", Value: ejson.Array(items...)},
	)
}

func buildFanoutPayload(broadcastID int64, kind string) ejson.Value {
	baseMs := time.Date(2026, time.December, 13, 12, 0, 0, 0, time.UTC).UnixMilli()
	tsMs := baseMs + broadcastID*1000

	if kind != "medium" {
		return ejson.Object(
			ejson.Field{Key: "broadcastId", Value: ejson.Int(broadcastID)},
			ejson.Field{Key: "kind", Value: ejson.String("small")},
			ejson.Field{Key: "ts", Value: ejson.Date(tsMs)},
			ejson.Field{Key: "seq", Value: ejson.Int(broadcastID)},
			ejson.Field{Key: "tag", Value: ejson.String("notify")},
		)
	}

	digest := make([]byte, 32)
	for i := range digest {
		digest[i] = byte((int64(i)*19 + broadcastID*7) & 0xff)
	}

	entries := make([]ejson.Value, fanoutMediumEntries)
	for i := range fanoutMediumEntries {
		entries[i] = ejson.Object(
			ejson.Field{Key: "id", Value: ejson.String(fmt.Sprintf("entry-%d-%d", broadcastID, i))},
			ejson.Field{Key: "score", Value: ejson.Float(float64(i)*12.5 + 0.25)},
			ejson.Field{Key: "active", Value: ejson.Bool(i%2 == 0)},
			ejson.Field{Key: "summary", Value: ejson.String(fmt.Sprintf("Fanout notification item #%d for broadcast %d with structured metadata", i, broadcastID))},
		)
	}

	return ejson.Object(
		ejson.Field{Key: "broadcastId", Value: ejson.Int(broadcastID)},
		ejson.Field{Key: "kind", Value: ejson.String("medium")},
		ejson.Field{Key: "issuedAt", Value: ejson.Date(tsMs)},
		ejson.Field{Key: "digest", Value: ejson.Binary(digest)},
		ejson.Field{Key: "entries", Value: ejson.Array(entries...)},
	)
}

func (h *benchHarness) startListener() (readyInfo, error) {
	origins := []string{"http://127.0.0.1"}
	httpHandler := httptransport.New(h.server, httptransport.Options{
		Origins:         origins,
		AllowOriginless: true,
		RateLimitMax:    rateLimitMax,
		RateLimitWindow: time.Minute,
	})
	h.wsHandler = websocket.New(h.server, websocket.Options{
		Origins:         origins,
		AllowOriginless: true,
		MaxMessageBytes: 4 * 1024 * 1024,
		RateLimitMax:    rateLimitMax,
		RateLimitWindow: time.Minute,
	})
	routes := http.NewServeMux()
	routes.Handle(protocol.HTTPPath, httpHandler)
	routes.Handle(protocol.WebSocketPath, h.wsHandler)

	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return readyInfo{}, err
	}
	h.listener = listener
	h.httpServer = &http.Server{
		Handler:           routes,
		ReadHeaderTimeout: 5 * time.Second,
	}
	go func() {
		if serveErr := h.httpServer.Serve(listener); serveErr != nil && !errors.Is(serveErr, http.ErrServerClosed) {
			log.Printf("bench server listen error: %v", serveErr)
		}
	}()

	tcpAddr, _ := listener.Addr().(*net.TCPAddr)
	return readyInfo{
		Port:      tcpAddr.Port,
		AuthToken: h.authToken,
		UserID:    benchUserID,
	}, nil
}

func captureCpuMemSnapshot() cpuMemSnapshot {
	var rusage syscall.Rusage
	_ = syscall.Getrusage(syscall.RUSAGE_SELF, &rusage)
	var mem runtime.MemStats
	runtime.ReadMemStats(&mem)
	return cpuMemSnapshot{
		userMs:   float64(rusage.Utime.Sec)*1000 + float64(rusage.Utime.Usec)/1000,
		systemMs: float64(rusage.Stime.Sec)*1000 + float64(rusage.Stime.Usec)/1000,
		sysBytes: mem.Sys,
		heapUsed: mem.HeapAlloc,
	}
}

func runMicro(id, label string, iterations, payloadBytes int, fn func()) microPhaseResult {
	warmup := min(250, max(25, iterations/10))
	for i := 0; i < warmup; i++ {
		fn()
	}
	start := time.Now()
	for i := 0; i < iterations; i++ {
		fn()
	}
	elapsedNs := max(int64(1), time.Since(start).Nanoseconds())
	totalMs := float64(elapsedNs) / 1e6
	return microPhaseResult{
		ID:           id,
		Label:        label,
		Iterations:   iterations,
		TotalMs:      totalMs,
		UsPerOp:      (totalMs * 1000) / float64(iterations),
		OpsPerSec:    (float64(iterations) / totalMs) * 1000,
		PayloadBytes: payloadBytes,
	}
}

func (h *benchHarness) runMicroPhases(mode string) ([]microPhaseResult, error) {
	scale := 1.0
	if mode == "quick" {
		scale = 0.2
	}
	smallIter := int(50_000 * scale)
	medIter := int(25_000 * scale)
	largeIter := int(1_500 * scale)
	invokeIter := int(15_000 * scale)

	codec := h.server.Codec()
	echoVal := buildEchoPayload(1)
	echoWire, err := codec.Stringify(echoVal, false)
	if err != nil {
		return nil, err
	}
	crudVal := buildCrudPayload(1)
	crudWire, err := codec.Stringify(crudVal, false)
	if err != nil {
		return nil, err
	}
	largeVal := buildLargeEJSONPayload(1, 1337)
	largeWire, err := codec.Stringify(largeVal, false)
	if err != nil {
		return nil, err
	}

	dummyClient := tf.NewClient("micro-bench")
	dummyClient.SetAuthenticated(true)
	dummyClient.SetContext(ejson.Object(
		ejson.Field{
			Key: "user",
			Value: ejson.Object(
				ejson.Field{Key: "_id", Value: ejson.String(benchUserID)},
				ejson.Field{Key: "email", Value: ejson.String(benchUserEmail)},
			),
		},
	))
	ctx := context.Background()

	results := []microPhaseResult{
		runMicro("ejson.encode.small", "EJSON.stringify (small echo)", smallIter, len(echoWire), func() {
			_, _ = codec.Stringify(echoVal, false)
		}),
		runMicro("ejson.decode.small", "EJSON.parse (small echo)", smallIter, len(echoWire), func() {
			_, _ = codec.Parse(echoWire)
		}),
		runMicro("ejson.encode.crud", "EJSON.stringify (CRUD payload)", medIter, len(crudWire), func() {
			_, _ = codec.Stringify(crudVal, false)
		}),
		runMicro("ejson.decode.crud", "EJSON.parse (CRUD payload)", medIter, len(crudWire), func() {
			_, _ = codec.Parse(crudWire)
		}),
		runMicro("ejson.encode.large", "EJSON.stringify (large nested EJSON)", largeIter, len(largeWire), func() {
			_, _ = codec.Stringify(largeVal, false)
		}),
		runMicro("ejson.decode.large", "EJSON.parse (large nested EJSON)", largeIter, len(largeWire), func() {
			_, _ = codec.Parse(largeWire)
		}),
		runMicro("auth.verifyAccessToken", "JWT VerifyAccessToken (HS256)", medIter, len(h.authToken), func() {
			_, _ = auth.VerifyAccessToken(h.authToken, h.authConfig, time.Now())
		}),
		runMicro("schema.zodSafeParse", "Go CRUD validator", medIter, len(crudWire), func() {
			_, _ = validateCrudParams(crudVal)
		}),
		runMicro("method.middlewareChain", "Go CRUD middlewares (2 steps)", invokeIter, len(crudWire), func() {
			v, _ := stampMiddleware(ctx, dummyClient, crudVal)
			_, _ = tagNormalizeMiddleware(ctx, dummyClient, v)
		}),
		runMicro("method.invokeDirect", "Server.Call (CRUD auth+validate+middleware)", invokeIter, len(crudWire), func() {
			_, _ = h.server.Call(ctx, methodCrudUpdate, crudVal, dummyClient)
		}),
	}
	return results, nil
}

func (h *benchHarness) close() {
	if h.profActive {
		pprof.StopCPUProfile()
		h.profActive = false
	}
	if h.wsHandler != nil {
		_ = h.wsHandler.Close()
	}
	if h.httpServer != nil {
		ctx, cancel := context.WithTimeout(context.Background(), shutdownTimeout)
		defer cancel()
		_ = h.httpServer.Shutdown(ctx)
	}
	if h.server != nil {
		_ = h.server.Close()
	}
}

func (h *benchHarness) handle(req ipcRequest) ipcResponse {
	switch req.Type {
	case "init":
		info, err := h.startListener()
		if err != nil {
			return ipcResponse{ID: req.ID, OK: false, Error: err.Error()}
		}
		return ipcResponse{ID: req.ID, OK: true, Type: "init", Data: info}
	case "runMicroPhases":
		res, err := h.runMicroPhases(req.Mode)
		if err != nil {
			return ipcResponse{ID: req.ID, OK: false, Error: err.Error()}
		}
		return ipcResponse{ID: req.ID, OK: true, Type: "runMicroPhases", Data: res}
	case "beginScenario":
		snap := captureCpuMemSnapshot()
		h.snapStart = &snap
		return ipcResponse{ID: req.ID, OK: true, Type: "beginScenario"}
	case "endScenario":
		endSnap := captureCpuMemSnapshot()
		startSnap := endSnap
		if h.snapStart != nil {
			startSnap = *h.snapStart
			h.snapStart = nil
		}
		return ipcResponse{
			ID:   req.ID,
			OK:   true,
			Type: "endScenario",
			Data: resourceDelta{
				CPUUserMs:          endSnap.userMs - startSnap.userMs,
				CPUSystemMs:        endSnap.systemMs - startSnap.systemMs,
				RSSDeltaBytes:      uint64Delta(endSnap.sysBytes, startSnap.sysBytes),
				HeapUsedDeltaBytes: uint64Delta(endSnap.heapUsed, startSnap.heapUsed),
				RSSEndBytes:        endSnap.sysBytes,
				HeapUsedEndBytes:   endSnap.heapUsed,
			},
		}
	case "startProfile":
		if h.profActive {
			pprof.StopCPUProfile()
			h.profActive = false
		}
		h.profBuf = &bytes.Buffer{}
		if err := pprof.StartCPUProfile(h.profBuf); err != nil {
			return ipcResponse{ID: req.ID, OK: false, Error: err.Error()}
		}
		h.profActive = true
		return ipcResponse{ID: req.ID, OK: true, Type: "startProfile"}
	case "stopProfile":
		if h.profActive {
			pprof.StopCPUProfile()
			h.profActive = false
		}
		if req.ProfilePath == "" || h.profBuf == nil {
			return ipcResponse{ID: req.ID, OK: false, Error: "missing profilePath or active profile"}
		}
		absOut := req.ProfilePath
		if !filepath.IsAbs(absOut) {
			absOut = filepath.Join(h.repoRoot, req.ProfilePath)
		}
		if err := os.MkdirAll(filepath.Dir(absOut), 0o750); err != nil {
			return ipcResponse{ID: req.ID, OK: false, Error: err.Error()}
		}
		if err := os.WriteFile(absOut, h.profBuf.Bytes(), 0o600); err != nil {
			return ipcResponse{ID: req.ID, OK: false, Error: err.Error()}
		}
		h.profBuf = nil
		return ipcResponse{
			ID:   req.ID,
			OK:   true,
			Type: "stopProfile",
			Data: profileStub{Role: "server", ProfilePath: req.ProfilePath},
		}
	case "getVoidCount":
		return ipcResponse{ID: req.ID, OK: true, Type: "getVoidCount", Data: h.voidProcessed.Load()}
	case "resetState":
		h.crudMu.Lock()
		clear(h.crudStore)
		h.crudMu.Unlock()
		h.voidProcessed.Store(0)
		return ipcResponse{ID: req.ID, OK: true, Type: "resetState"}
	case "shutdown":
		h.close()
		return ipcResponse{ID: req.ID, OK: true, Type: "shutdown"}
	default:
		return ipcResponse{ID: req.ID, OK: false, Error: fmt.Sprintf("unknown IPC command %q", req.Type)}
	}
}

func main() {
	log.SetOutput(os.Stderr)
	cwd, err := os.Getwd()
	if err != nil {
		log.Fatalf("resolve cwd: %v", err)
	}
	harness, err := newBenchHarness(cwd)
	if err != nil {
		log.Fatalf("init bench harness: %v", err)
	}
	defer harness.close()

	scanner := bufio.NewScanner(os.Stdin)
	scanner.Buffer(make([]byte, 64*1024), 4*1024*1024)
	encoder := json.NewEncoder(os.Stdout)

	for scanner.Scan() {
		line := strings.TrimSpace(scanner.Text())
		if line == "" {
			continue
		}
		var req ipcRequest
		if err := json.Unmarshal([]byte(line), &req); err != nil {
			_ = encoder.Encode(ipcResponse{OK: false, Error: err.Error()})
			continue
		}
		resp := harness.handle(req)
		if err := encoder.Encode(resp); err != nil {
			log.Fatalf("write IPC response: %v", err)
		}
		if req.Type == "shutdown" {
			return
		}
	}
	if err := scanner.Err(); err != nil {
		log.Fatalf("stdin read error: %v", err)
	}
}

// uint64Delta computes a signed memory counter difference clamped to int64.
func uint64Delta(end, start uint64) int64 {
	if end >= start {
		diff := end - start
		if diff > math.MaxInt64 {
			return math.MaxInt64
		}

		return int64(diff)
	}

	diff := start - end
	if diff > math.MaxInt64 {
		return math.MinInt64
	}

	return -int64(diff)
}
