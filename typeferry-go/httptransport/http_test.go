package httptransport

import (
	"context"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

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
