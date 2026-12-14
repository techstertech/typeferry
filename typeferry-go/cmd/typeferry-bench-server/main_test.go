package main

import (
	"context"
	"testing"

	"github.com/leonardoventurini/typeferry/typeferry-go/ejson"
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
