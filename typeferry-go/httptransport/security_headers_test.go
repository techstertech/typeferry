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

func assertBaselineSecurityHeaders(t *testing.T, headers http.Header) {
	t.Helper()
	if got := headers.Get("X-Content-Type-Options"); got != DefaultXContentTypeOptions {
		t.Fatalf("X-Content-Type-Options = %q, want %q", got, DefaultXContentTypeOptions)
	}
	if got := headers.Get("X-Frame-Options"); got != DefaultXFrameOptions {
		t.Fatalf("X-Frame-Options = %q, want %q", got, DefaultXFrameOptions)
	}
	if got := headers.Get("Referrer-Policy"); got != DefaultReferrerPolicy {
		t.Fatalf("Referrer-Policy = %q, want %q", got, DefaultReferrerPolicy)
	}
	if got := headers.Get("Permissions-Policy"); got != DefaultPermissionsPolicy {
		t.Fatalf("Permissions-Policy = %q, want %q", got, DefaultPermissionsPolicy)
	}
	if got := headers.Get("Cross-Origin-Resource-Policy"); got != "" {
		t.Fatalf("Cross-Origin-Resource-Policy = %q, want empty", got)
	}
	if got := headers.Get("Cross-Origin-Embedder-Policy"); got != "" {
		t.Fatalf("Cross-Origin-Embedder-Policy = %q, want empty", got)
	}
}

func TestSecurityHeadersNonProductionDefaults(t *testing.T) {
	t.Setenv("TYPEFERRY_ENV", "")
	t.Setenv("NODE_ENV", "")
	t.Setenv("GO_ENV", "")

	server := runtime.NewServer()
	_ = server.AddMethod("ping", func(_ context.Context, _ *runtime.Client, _ ejson.Value) (ejson.Value, error) {
		return ejson.String("pong"), nil
	}, runtime.MethodOptions{})

	handler := New(server, Options{
		Origins:      []string{"https://app.example.test"},
		MaxBodyBytes: 64,
		RateLimitMax: 1,
	})

	req := httptest.NewRequest(http.MethodPost, protocol.HTTPPath, strings.NewReader(`{"context":{},"payload":{"method":"ping"}}`))
	req.Header.Set("Origin", "https://app.example.test")
	okRec := httptest.NewRecorder()
	handler.ServeHTTP(okRec, req)
	if okRec.Code != http.StatusOK {
		t.Fatalf("status = %d, want 200", okRec.Code)
	}
	assertBaselineSecurityHeaders(t, okRec.Header())
	if got := okRec.Header().Get("Strict-Transport-Security"); got != "" {
		t.Fatalf("Strict-Transport-Security = %q, want empty outside production", got)
	}
	if got := okRec.Header().Get("Content-Security-Policy"); got != "" {
		t.Fatalf("Content-Security-Policy = %q, want empty outside production", got)
	}

	// Rate limited 429, origin-rejected 403, not-found 404, method-not-allowed 405
	cases := []struct {
		name   string
		method string
		path   string
		origin string
		status int
	}{
		{"429", http.MethodPost, protocol.HTTPPath, "https://app.example.test", http.StatusTooManyRequests},
		{"403", http.MethodPost, protocol.HTTPPath, "https://evil.example.test", http.StatusForbidden},
		{"404", http.MethodGet, "/unknown", "", http.StatusNotFound},
		{"405", http.MethodGet, protocol.HTTPPath, "", http.StatusMethodNotAllowed},
	}
	for _, tc := range cases {
		r := httptest.NewRequest(tc.method, tc.path, strings.NewReader(`{}`))
		if tc.origin != "" {
			r.Header.Set("Origin", tc.origin)
		}
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, r)
		if rec.Code != tc.status {
			t.Fatalf("%s status = %d, want %d", tc.name, rec.Code, tc.status)
		}
		assertBaselineSecurityHeaders(t, rec.Header())
	}
}

func TestSecurityHeadersProductionDefaults(t *testing.T) {
	t.Setenv("TYPEFERRY_ENV", "production")

	server := runtime.NewServer()
	handler := New(server, Options{Origins: []string{"https://app.example.test"}, DisableRateLimit: true})

	req := httptest.NewRequest(http.MethodPost, protocol.HTTPPath, strings.NewReader(`{}`))
	req.Header.Set("Origin", "https://app.example.test")
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)

	assertBaselineSecurityHeaders(t, rec.Header())
	if got := rec.Header().Get("Strict-Transport-Security"); got != DefaultStrictTransportSecurity {
		t.Fatalf("Strict-Transport-Security = %q, want %q", got, DefaultStrictTransportSecurity)
	}
	if got := rec.Header().Get("Content-Security-Policy"); got != DefaultAPIContentSecurityPolicy {
		t.Fatalf("Content-Security-Policy = %q, want %q", got, DefaultAPIContentSecurityPolicy)
	}
}

func TestSecurityHeadersDisableAndOverrides(t *testing.T) {
	t.Setenv("TYPEFERRY_ENV", "")

	server := runtime.NewServer()
	disabled := New(server, Options{DisableSecurityHeaders: true, DisableRateLimit: true})
	disabledRec := httptest.NewRecorder()
	disabled.ServeHTTP(disabledRec, httptest.NewRequest(http.MethodPost, protocol.HTTPPath, strings.NewReader(`{}`)))
	if got := disabledRec.Header().Get("X-Content-Type-Options"); got != "" {
		t.Fatalf("expected disabled security headers, got X-Content-Type-Options=%q", got)
	}

	custom := New(server, Options{
		DisableRateLimit: true,
		SecurityHeaders: &SecurityHeadersOptions{
			DisablePermissionsPolicy:      true,
			XFrameOptions:                 "SAMEORIGIN",
			EnableStrictTransportSecurity: true,
			StrictTransportSecurity:       "max-age=7200",
			EnableContentSecurityPolicy:   true,
			ContentSecurityPolicy:         "default-src 'self'",
		},
	})
	rec := httptest.NewRecorder()
	rec.Header().Set("X-Frame-Options", "DENY")
	custom.ServeHTTP(rec, httptest.NewRequest(http.MethodPost, protocol.HTTPPath, strings.NewReader(`{}`)))

	if got := rec.Header().Get("X-Frame-Options"); got != "DENY" {
		t.Fatalf("pre-existing X-Frame-Options overwritten: got %q", got)
	}
	if got := rec.Header().Get("Permissions-Policy"); got != "" {
		t.Fatalf("Permissions-Policy = %q, want disabled", got)
	}
	if got := rec.Header().Get("Strict-Transport-Security"); got != "max-age=7200" {
		t.Fatalf("Strict-Transport-Security = %q, want max-age=7200", got)
	}
	if got := rec.Header().Get("Content-Security-Policy"); got != "default-src 'self'" {
		t.Fatalf("Content-Security-Policy = %q, want default-src 'self'", got)
	}
}

func TestSecurityHeadersPanicsOnControlChars(t *testing.T) {
	server := runtime.NewServer()
	for _, bad := range []string{"nosniff\r\nX-Evil: 1", "deny\nX-Evil: 1", "ok\x00bad", "nosniff\u2014bad"} {
		func() {
			defer func() {
				if recover() == nil {
					t.Fatalf("expected panic for %q", bad)
				}
			}()
			_ = New(server, Options{
				SecurityHeaders: &SecurityHeadersOptions{XContentTypeOptions: bad},
			})
		}()
	}
}
