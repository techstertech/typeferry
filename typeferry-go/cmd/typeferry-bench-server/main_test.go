package main

import (
	"context"
	"fmt"
	"math"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/leonardoventurini/typeferry/typeferry-go/ejson"
	"github.com/leonardoventurini/typeferry/typeferry-go/protocol"
	tf "github.com/leonardoventurini/typeferry/typeferry-go/runtime"
)

func TestCrudValidationAndMiddleware(t *testing.T) {
	valid := ejson.Object(
		ejson.Field{Key: "id", Value: ejson.String("rec-1")},
		ejson.Field{Key: "title", Value: ejson.String("  Hello Item  ")},
		ejson.Field{Key: "count", Value: ejson.Int(4)},
		ejson.Field{Key: "tags", Value: ejson.Array(ejson.String("ALPHA"), ejson.String("Beta"))},
		ejson.Field{Key: "active", Value: ejson.Bool(true)},
	)
	if _, issues := validateCrudParams(valid); len(issues) != 0 {
		t.Fatalf("expected valid payload to pass, got issues: %+v", issues)
	}

	invalid := ejson.Object(ejson.Field{Key: "id", Value: ejson.String("")})
	if _, issues := validateCrudParams(invalid); len(issues) == 0 {
		t.Fatalf("expected invalid payload to report issues")
	}

	ctx := context.Background()
	client := tf.NewClient("test")
	stamped, err := stampMiddleware(ctx, client, valid)
	if err != nil {
		t.Fatalf("stampMiddleware failed: %v", err)
	}
	normalized, err := tagNormalizeMiddleware(ctx, client, stamped)
	if err != nil {
		t.Fatalf("tagNormalizeMiddleware failed: %v", err)
	}

	titleVal, _ := normalized.Lookup("title")
	if title, _ := titleVal.Text(); title != "Hello Item" {
		t.Fatalf("expected trimmed title, got %q", title)
	}
	tagsVal, _ := normalized.Lookup("tags")
	items := tagsVal.Items()
	if first, _ := items[0].Text(); first != "alpha" {
		t.Fatalf("expected lowercased tag, got %q", first)
	}
}

func TestBenchHarnessMethodsAndReset(t *testing.T) {
	h, err := newBenchHarness(t.TempDir())
	if err != nil {
		t.Fatalf("newBenchHarness failed: %v", err)
	}
	defer h.close()

	ctx := context.Background()
	client := tf.NewClient("unit-client")
	client.SetAuthenticated(true)

	crudRes, err := h.server.Call(ctx, methodCrudUpdate, buildCrudPayload(1), client)
	if err != nil {
		t.Fatalf("crud call failed: %v", err)
	}
	revVal, ok := crudRes.Lookup("revision")
	if rev, _ := revVal.Integer(); !ok || rev != 1 {
		t.Fatalf("expected revision 1, got %v (ok=%v)", rev, ok)
	}

	if _, err := h.server.Call(ctx, methodVoidTrack, ejson.Null(), client); err != nil {
		t.Fatalf("voidTrack failed: %v", err)
	}
	barrierRes, err := h.server.Call(ctx, methodVoidBarrier, ejson.Null(), client)
	if err != nil {
		t.Fatalf("voidBarrier failed: %v", err)
	}
	countVal, _ := barrierRes.Lookup("voidProcessedCount")
	if count, _ := countVal.Integer(); count != 1 {
		t.Fatalf("expected voidProcessedCount=1, got %d", count)
	}

	large := buildLargeEJSONPayload(0, 2026)
	itemsVal, ok := large.Lookup("items")
	if !ok || len(itemsVal.Items()) != largeRecordCount {
		t.Fatalf("expected %d large EJSON items, got %d", largeRecordCount, len(itemsVal.Items()))
	}

	resetResp := h.handle(ipcRequest{ID: "r1", Type: "resetState"})
	if !resetResp.OK {
		t.Fatalf("resetState failed: %s", resetResp.Error)
	}
	if h.voidProcessed.Load() != 0 {
		t.Fatalf("expected voidProcessed reset to 0, got %d", h.voidProcessed.Load())
	}
}

func TestFanoutEventBroadcastSubscription(t *testing.T) {
	h, err := newBenchHarness(t.TempDir())
	if err != nil {
		t.Fatalf("newBenchHarness failed: %v", err)
	}
	defer h.close()

	ready, err := h.startListener()
	if err != nil {
		t.Fatalf("startListener failed: %v", err)
	}

	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()

	wsURL := fmt.Sprintf("ws://127.0.0.1:%d%s?uuid=test-sub-1", ready.Port, protocol.WebSocketPath)
	conn, _, err := websocket.Dial(ctx, wsURL, nil)
	if err != nil {
		t.Fatalf("dial ws failed: %v", err)
	}
	defer func() { _ = conn.Close(websocket.StatusNormalClosure, "done") }()

	codec := ejson.NewCodec()
	sendFrame := func(frame ejson.Value) {
		t.Helper()
		encoded, encErr := codec.Stringify(frame, false)
		if encErr != nil {
			t.Fatalf("stringify frame: %v", encErr)
		}
		if writeErr := conn.Write(ctx, websocket.MessageText, []byte(encoded)); writeErr != nil {
			t.Fatalf("write ws frame: %v", writeErr)
		}
	}
	readFrame := func() ejson.Value {
		t.Helper()
		_, raw, readErr := conn.Read(ctx)
		if readErr != nil {
			t.Fatalf("read ws frame: %v", readErr)
		}
		parsed, parseErr := codec.Parse(string(raw))
		if parseErr != nil {
			t.Fatalf("parse ws frame %q: %v", string(raw), parseErr)
		}
		return parsed
	}

	authFrame := readFrame()
	if typVal, _ := authFrame.Lookup("t"); true {
		if typText, _ := typVal.Text(); typText != protocol.MessageAuth {
			t.Fatalf("expected initial auth frame, got %q", typText)
		}
	}

	sendFrame(ejson.Object(
		ejson.Field{Key: "t", Value: ejson.String(protocol.MessageRPC)},
		ejson.Field{Key: "id", Value: ejson.String("sub-1")},
		ejson.Field{Key: "method", Value: ejson.String(protocol.MethodOn)},
		ejson.Field{
			Key: "params",
			Value: ejson.Object(
				ejson.Field{Key: "events", Value: ejson.Array(ejson.String(eventFanout))},
				ejson.Field{Key: "channel", Value: ejson.String("bench-room")},
			),
		},
	))
	subResp := readFrame()
	if resVal, ok := subResp.Lookup("result"); !ok {
		t.Fatalf("missing rpc:on result: %+v", subResp)
	} else if fanVal, ok := resVal.Lookup(eventFanout); !ok {
		t.Fatalf("missing bench.fanout subscription key")
	} else if subscribed, _ := fanVal.Boolean(); !subscribed {
		t.Fatalf("expected bench.fanout=true subscription")
	}

	caller := tf.NewClient("broadcaster")
	for idx, kind := range []string{"small", "medium"} {
		res, callErr := h.server.Call(ctx, methodFanoutBroadcast, ejson.Object(
			ejson.Field{Key: "channel", Value: ejson.String("bench-room")},
			ejson.Field{Key: "broadcastId", Value: ejson.Int(int64(idx + 1))},
			ejson.Field{Key: "payloadKind", Value: ejson.String(kind)},
		), caller)
		if callErr != nil {
			t.Fatalf("fanoutBroadcast(%s) failed: %v", kind, callErr)
		}
		if okVal, _ := res.Lookup("ok"); okVal.Kind() != ejson.KindBool {
			t.Fatalf("unexpected broadcast result: %+v", res)
		}

		eventFrame := readFrame()
		typVal, _ := eventFrame.Lookup("t")
		if typText, _ := typVal.Text(); typText != protocol.MessageEvent {
			t.Fatalf("expected event frame, got %q", typText)
		}
		paramsVal, _ := eventFrame.Lookup("params")
		bidVal, _ := paramsVal.Lookup("broadcastId")
		if bid, ok := bidVal.Integer(); !ok || bid != int64(idx+1) {
			t.Fatalf("broadcastId = %d (ok=%v), want %d", bid, ok, idx+1)
		}
		kindVal, _ := paramsVal.Lookup("kind")
		if k, _ := kindVal.Text(); k != kind {
			t.Fatalf("kind = %q, want %q", k, kind)
		}
	}
}

func TestUint64Delta(t *testing.T) {
	t.Parallel()

	cases := []struct {
		name  string
		end   uint64
		start uint64
		want  int64
	}{
		{name: "zero delta", end: 1024, start: 1024, want: 0},
		{name: "positive delta", end: 4096, start: 1024, want: 3072},
		{name: "negative delta", end: 1024, start: 4096, want: -3072},
		{name: "max positive clamp", end: math.MaxUint64, start: 0, want: math.MaxInt64},
		{name: "max negative clamp", end: 0, start: math.MaxUint64, want: math.MinInt64},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			t.Parallel()
			if got := uint64Delta(tc.end, tc.start); got != tc.want {
				t.Fatalf("uint64Delta(%d, %d) = %d, want %d", tc.end, tc.start, got, tc.want)
			}
		})
	}
}
