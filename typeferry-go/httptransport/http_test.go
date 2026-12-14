package httptransport

import (
	"context"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/leonardoventurini/typeferry/typeferry-go/ejson"
	"github.com/leonardoventurini/typeferry/typeferry-go/protocol"
	"github.com/leonardoventurini/typeferry/typeferry-go/runtime"
)

func TestOriginAndBodyLimits(t *testing.T) {
	server := runtime.NewServer()
	app := New(server, Options{Origins: []string{"https://example.test"}, MaxBodyBytes: 8, DisableRateLimit: true})
	for _, example := range []struct {
		origin, body string
		status       int
	}{
		{"", "{}", http.StatusForbidden},
		{"https://other.test", "{}", http.StatusForbidden},
		{"https://example.test", strings.Repeat("x", 9), http.StatusRequestEntityTooLarge},
	} {
		request := httptest.NewRequest(http.MethodPost, protocol.HTTPPath, strings.NewReader(example.body))
		if example.origin != "" {
			request.Header.Set("Origin", example.origin)
		}
		response := httptest.NewRecorder()
		app.ServeHTTP(response, request)
		if response.Code != example.status {
			t.Fatalf("origin %q, body size %d: status %d", example.origin, len(example.body), response.Code)
		}
	}
}

func TestRateLimitAndResponseHeaders(t *testing.T) {
	server := runtime.NewServer()
	if err := server.AddMethod("hello", func(_ context.Context, client *runtime.Client, _ ejson.Value) (ejson.Value, error) {
		client.AddResponseHeader("Set-Cookie", "session=one")
		client.AddResponseHeader("Set-Cookie", "other=two")
		return ejson.String("world"), nil
	}, runtime.MethodOptions{}); err != nil {
		t.Fatal(err)
	}
	app := New(server, Options{RateLimitMax: 1})
	requestBody := `{"context":{},"payload":{"method":"hello"}}`
	first := httptest.NewRecorder()
	app.ServeHTTP(first, httptest.NewRequest(http.MethodPost, protocol.HTTPPath, strings.NewReader(requestBody)))
	if first.Code != http.StatusOK || len(first.Header().Values("Set-Cookie")) != 2 {
		t.Fatalf("first response = %d, headers %v", first.Code, first.Header())
	}
	second := httptest.NewRecorder()
	app.ServeHTTP(second, httptest.NewRequest(http.MethodPost, protocol.HTTPPath, strings.NewReader(requestBody)))
	if second.Code != http.StatusTooManyRequests || second.Header().Get("RateLimit-Limit") != "1" {
		t.Fatalf("second response = %d, headers %v", second.Code, second.Header())
	}
}

func TestRateLimitWindowResetBurstAndSaturation(t *testing.T) {
	server := runtime.NewServer()
	if err := server.AddMethod("ping", func(_ context.Context, _ *runtime.Client, _ ejson.Value) (ejson.Value, error) {
		return ejson.Bool(true), nil
	}, runtime.MethodOptions{}); err != nil {
		t.Fatal(err)
	}

	app := New(server, Options{RateLimitMax: 1, RateLimitWindow: 25 * time.Millisecond})
	body := `{"context":{},"payload":{"method":"ping"}}`

	first := httptest.NewRecorder()
	app.ServeHTTP(first, httptest.NewRequest(http.MethodPost, protocol.HTTPPath, strings.NewReader(body)))
	if first.Code != http.StatusOK {
		t.Fatalf("first status = %d, want 200", first.Code)
	}

	blocked := httptest.NewRecorder()
	app.ServeHTTP(blocked, httptest.NewRequest(http.MethodPost, protocol.HTTPPath, strings.NewReader(body)))
	if blocked.Code != http.StatusTooManyRequests {
		t.Fatalf("second status = %d, want 429", blocked.Code)
	}

	time.Sleep(35 * time.Millisecond)

	resetOK := httptest.NewRecorder()
	app.ServeHTTP(resetOK, httptest.NewRequest(http.MethodPost, protocol.HTTPPath, strings.NewReader(body)))
	if resetOK.Code != http.StatusOK {
		t.Fatalf("after window reset status = %d, want 200", resetOK.Code)
	}

	burstLimit := &limiter{
		entries: make(map[string]rateWindow),
		max:     100_000,
		window:  time.Minute,
	}
	start := time.Now()
	for i := range 10_000 {
		allowed, _, _ := burstLimit.consume("127.0.0.1")
		if !allowed {
			t.Fatalf("unexpected rate limit at iteration %d", i)
		}
	}
	if elapsed := time.Since(start); elapsed > 50*time.Millisecond {
		t.Fatalf("10,000 limiter checks took %s, expected O(1) (<50ms)", elapsed)
	}

	satLimit := &limiter{
		entries: make(map[string]rateWindow),
		max:     1,
		window:  time.Minute,
	}
	for i := range maxLimiterEntries + 50 {
		satLimit.consume(fmt.Sprintf("ip-%d", i))
	}
	if len(satLimit.entries) > maxLimiterEntries {
		t.Fatalf("limiter map size %d exceeds cap %d", len(satLimit.entries), maxLimiterEntries)
	}
}
