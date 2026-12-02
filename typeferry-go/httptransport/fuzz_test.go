package httptransport

import (
	"bytes"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/leonardoventurini/typeferry/typeferry-go/protocol"
	"github.com/leonardoventurini/typeferry/typeferry-go/runtime"
)

func FuzzHandleMalformedHTTPRequests(f *testing.F) {
	seeds := [][]byte{
		[]byte(""),
		[]byte("null"),
		[]byte("{}"),
		[]byte(`{"method":"missing","params":{}}`),
		[]byte(`{"method":123,"params":[]}`),
		[]byte(`{"$date":"not-a-number"}`),
		{0x00, 0xff, 0xfe, 0x01},
	}
	for _, seed := range seeds {
		f.Add(seed, "https://app.example", "Bearer invalid", "client-1")
	}

	server := runtime.NewServer()
	handler := New(server, Options{
		Origins:          []string{"https://app.example"},
		MaxBodyBytes:     4096,
		DisableRateLimit: true,
	})

	f.Fuzz(func(t *testing.T, body []byte, origin, apiKey, clientID string) {
		req := httptest.NewRequest(http.MethodPost, protocol.HTTPPath, bytes.NewReader(body))
		req.Header.Set("Content-Type", "text/plain")
		if origin != "" {
			req.Header.Set("Origin", origin)
		}
		if apiKey != "" {
			req.Header.Set("x-api-key", apiKey)
		}
		if clientID != "" {
			req.Header.Set("x-client-id", clientID)
		}

		recorder := httptest.NewRecorder()
		handler.ServeHTTP(recorder, req)

		if recorder.Code < 200 || recorder.Code >= 600 {
			t.Fatalf("unexpected HTTP status code: %d", recorder.Code)
		}
	})
}
