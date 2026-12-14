package websocket

import (
	"context"
	"fmt"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/leonardoventurini/typeferry/typeferry-go/ejson"
	"github.com/leonardoventurini/typeferry/typeferry-go/runtime"
)

func TestHTTPUpgradeOriginAndRPC(t *testing.T) {
	server := runtime.NewServer()
	handler := New(server, Options{Origins: []string{"https://studio.test"}})
	host := httptest.NewServer(handler)
	defer host.Close()
	defer handler.Close()
	url := "ws" + strings.TrimPrefix(host.URL, "http") + "/typeferry-ws?uuid=browser"
	if _, _, err := websocket.Dial(context.Background(), url, nil); err == nil {
		t.Fatal("missing origin was accepted")
	}
	connection, _, err := websocket.Dial(context.Background(), url, &websocket.DialOptions{HTTPHeader: map[string][]string{"Origin": {"https://studio.test"}}})
	if err != nil {
		t.Fatal(err)
	}
	defer connection.CloseNow()
	_, frame, err := connection.Read(context.Background())
	if err != nil || string(frame) != `{"t":"auth","authenticated":false}` {
		t.Fatalf("auth frame %s: %v", frame, err)
	}
	if err := connection.Write(context.Background(), websocket.MessageText, []byte(`{"t":"rpc","id":"x","method":"missing"}`)); err != nil {
		t.Fatal(err)
	}
	_, frame, err = connection.Read(context.Background())
	if err != nil || string(frame) != `{"t":"rpc:res","id":"x","error":"Method Not Found"}` {
		t.Fatalf("RPC frame %s: %v", frame, err)
	}
	if err := handler.Close(); err != nil {
		t.Fatal(err)
	}
	readCtx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if _, _, err := connection.Read(readCtx); err == nil {
		t.Fatal("shutdown left upgraded socket open")
	}
}

func TestCancelledAuthenticationCannotAuthenticateLater(t *testing.T) {
	server := runtime.NewServer()
	socket := &fixtureSocket{}
	auth := func(ctx context.Context, _ *runtime.Client, _ Handshake) (ejson.Value, error) {
		<-ctx.Done()
		return ejson.Object(ejson.Field{Key: "user", Value: ejson.Object(ejson.Field{Key: "_id", Value: ejson.String("late")})}), nil
	}
	dispatcher := NewDispatcher(server, socket, nil, auth)
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	if err := dispatcher.Open(ctx); err != nil {
		t.Fatal(err)
	}
	if dispatcher.Client().Authenticated() {
		t.Fatal("late result authenticated a cancelled connection")
	}
	if got := socket.next(t); got["authenticated"] != false {
		t.Fatalf("auth frame: %v", got)
	}
}

func TestAuthenticationTimeoutIgnoresLateResult(t *testing.T) {
	server := runtime.NewServer()
	socket := &fixtureSocket{}
	release := make(chan struct{})
	dispatcher := NewDispatcher(server, socket, nil, func(context.Context, *runtime.Client, Handshake) (ejson.Value, error) {
		<-release
		return ejson.Object(ejson.Field{Key: "user", Value: ejson.String("late")}), nil
	})
	dispatcher.authTimeout = 10 * time.Millisecond
	if err := dispatcher.Open(context.Background()); err != nil {
		t.Fatal(err)
	}
	close(release)
	if frame := socket.next(t); frame["authenticated"] != false {
		t.Fatalf("timeout auth frame = %v", frame)
	}
	if dispatcher.Client().Authenticated() {
		t.Fatal("late auth result changed client")
	}
}

func TestClientPingReceivesPong(t *testing.T) {
	server := runtime.NewServer()
	socket := &fixtureSocket{}
	dispatcher := NewDispatcher(server, socket, nil, nil)
	if err := dispatcher.Open(context.Background()); err != nil {
		t.Fatal(err)
	}
	socket.next(t)
	dispatcher.Receive(context.Background(), `{"t":"ping"}`)
	if frame := socket.next(t); frame["t"] != "pong" {
		t.Fatalf("frame = %v", frame)
	}
}

func TestHandshakeAuthRejectsWithoutTokenFallback(t *testing.T) {
	server := runtime.NewServer()
	if err := server.SetAuth(func(_ context.Context, _ *runtime.Client, _ ejson.Value) (ejson.Value, error) {
		return ejson.Object(ejson.Field{Key: "user", Value: ejson.String("token-user")}), nil
	}, func(context.Context, *runtime.Client, ejson.Value) (ejson.Value, error) { return ejson.Bool(true), nil }); err != nil {
		t.Fatal(err)
	}
	socket := &fixtureSocket{}
	dispatcher := NewDispatcher(server, socket, map[string]string{"token": "good"}, func(context.Context, *runtime.Client, Handshake) (ejson.Value, error) { return ejson.Null(), nil })
	if err := dispatcher.Open(context.Background()); err != nil {
		t.Fatal(err)
	}
	if frame := socket.next(t); frame["authenticated"] != false {
		t.Fatalf("handshake fallback: %v", frame)
	}
}

func TestRPCConnectionRateLimit(t *testing.T) {
	server := runtime.NewServer()
	if err := server.AddMethod("echo", func(_ context.Context, _ *runtime.Client, value ejson.Value) (ejson.Value, error) { return value, nil }, runtime.MethodOptions{}); err != nil {
		t.Fatal(err)
	}
	socket := &fixtureSocket{}
	dispatcher := NewDispatcher(server, socket, nil, nil)
	dispatcher.SetRateLimit(1, time.Minute)
	if err := dispatcher.Open(context.Background()); err != nil {
		t.Fatal(err)
	}
	socket.next(t)
	dispatcher.Receive(context.Background(), `{"t":"rpc","id":"one","method":"echo","params":1}`)
	if frame := socket.next(t); frame["result"] != float64(1) {
		t.Fatalf("first response = %v", frame)
	}
	dispatcher.Receive(context.Background(), `{"t":"rpc","id":"two","method":"echo","params":2}`)
	if frame := socket.next(t); frame["error"] != "Rate Limit Exceeded" {
		t.Fatalf("limit response = %v", frame)
	}
	dispatcher.Receive(context.Background(), `{"t":"rpc:void","method":"echo","params":3}`)
	if !socket.empty() {
		t.Fatal("void rate-limit response was not silent")
	}
}

func TestWSWorkerPoolReusesWorkersAndPreservesConcurrencyAndVoidBurst(t *testing.T) {
	server := runtime.NewServer()
	var processed atomic.Int64
	unblockCh := make(chan struct{})
	var unblockOnce sync.Once

	if err := server.AddMethod("noop", func(context.Context, *runtime.Client, ejson.Value) (ejson.Value, error) {
		return ejson.Null(), nil
	}, runtime.MethodOptions{}); err != nil {
		t.Fatal(err)
	}
	if err := server.AddMethod("block", func(ctx context.Context, _ *runtime.Client, _ ejson.Value) (ejson.Value, error) {
		select {
		case <-unblockCh:
			return ejson.String("unblocked"), nil
		case <-ctx.Done():
			return ejson.Null(), ctx.Err()
		}
	}, runtime.MethodOptions{}); err != nil {
		t.Fatal(err)
	}
	if err := server.AddMethod("unblock", func(context.Context, *runtime.Client, ejson.Value) (ejson.Value, error) {
		unblockOnce.Do(func() { close(unblockCh) })
		return ejson.Bool(true), nil
	}, runtime.MethodOptions{}); err != nil {
		t.Fatal(err)
	}
	if err := server.AddMethod("inc", func(context.Context, *runtime.Client, ejson.Value) (ejson.Value, error) {
		processed.Add(1)
		return ejson.Null(), nil
	}, runtime.MethodOptions{}); err != nil {
		t.Fatal(err)
	}
	if err := server.AddMethod("waitCount", func(_ context.Context, _ *runtime.Client, want ejson.Value) (ejson.Value, error) {
		target, _ := want.Integer()
		deadline := time.Now().Add(2 * time.Second)
		for time.Now().Before(deadline) {
			if processed.Load() >= target {
				return ejson.Int(processed.Load()), nil
			}
			time.Sleep(time.Millisecond)
		}
		return ejson.Int(processed.Load()), nil
	}, runtime.MethodOptions{}); err != nil {
		t.Fatal(err)
	}

	handler := New(server, Options{DisableRateLimit: true, AllowOriginless: true})
	host := httptest.NewServer(handler)
	defer host.Close()
	defer func() {
		if err := handler.Close(); err != nil {
			t.Fatal(err)
		}
	}()

	wsURL := "ws" + strings.TrimPrefix(host.URL, "http") + "/typeferry-ws"
	conn, _, err := websocket.Dial(context.Background(), wsURL, nil)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.CloseNow()
	if _, _, err := conn.Read(context.Background()); err != nil {
		t.Fatal(err)
	}

	// Warm up one pooled worker so subsequent concurrent calls test idle handoff.
	if err := conn.Write(context.Background(), websocket.MessageText, []byte(`{"t":"rpc","id":"warm","method":"noop","params":0}`)); err != nil {
		t.Fatal(err)
	}
	warmCtx, warmCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer warmCancel()
	if _, _, err := conn.Read(warmCtx); err != nil {
		t.Fatalf("warmup read failed: %v", err)
	}

	// Verify concurrent execution even when an idle worker is parked on workerCh.
	if err := conn.Write(context.Background(), websocket.MessageText, []byte(`{"t":"rpc","id":"b1","method":"block","params":null}`)); err != nil {
		t.Fatal(err)
	}
	if err := conn.Write(context.Background(), websocket.MessageText, []byte(`{"t":"rpc","id":"u1","method":"unblock","params":null}`)); err != nil {
		t.Fatal(err)
	}
	concCtx, concCancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer concCancel()
	var gotBlock, gotUnblock bool
	for range 2 {
		_, frame, err := conn.Read(concCtx)
		if err != nil {
			t.Fatalf("concurrent RPC read failed: %v", err)
		}
		text := string(frame)
		if strings.Contains(text, `"id":"b1"`) && strings.Contains(text, `"result":"unblocked"`) {
			gotBlock = true
		}
		if strings.Contains(text, `"id":"u1"`) && strings.Contains(text, `"result":true`) {
			gotUnblock = true
		}
	}
	if !gotBlock || !gotUnblock {
		t.Fatalf("missing concurrent RPC responses (gotBlock=%v, gotUnblock=%v)", gotBlock, gotUnblock)
	}

	// Stay within the per-connection maxConcurrentRPCs cap (64) across waves.
	const waves = 10
	const waveSize = 50
	for w := range waves {
		for i := range waveSize {
			msg := fmt.Sprintf(`{"t":"rpc:void","method":"inc","params":%d}`, w*waveSize+i)
			if err := conn.Write(context.Background(), websocket.MessageText, []byte(msg)); err != nil {
				t.Fatal(err)
			}
		}

		wantTotal := (w + 1) * waveSize
		barrierID := fmt.Sprintf("barrier-%d", w)
		barrier := fmt.Sprintf(`{"t":"rpc","id":%q,"method":"waitCount","params":%d}`, barrierID, wantTotal)
		if err := conn.Write(context.Background(), websocket.MessageText, []byte(barrier)); err != nil {
			t.Fatal(err)
		}

		ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
		_, frame, err := conn.Read(ctx)
		cancel()
		if err != nil {
			t.Fatalf("barrier wave %d read failed: %v", w, err)
		}
		if !strings.Contains(string(frame), fmt.Sprintf(`"result":%d`, wantTotal)) {
			t.Fatalf("wave %d unexpected barrier result %s (processed=%d)", w, frame, processed.Load())
		}
	}
}
