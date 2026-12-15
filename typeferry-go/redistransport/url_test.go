package redistransport

import (
	"context"
	"strings"
	"testing"

	"github.com/leonardoventurini/typeferry/typeferry-go/runtime"
)

func TestParseURLSupportsValkeyAndTLSAndFailsClosedOnInvalidSchemes(t *testing.T) {
	plain, err := ParseURL("valkey://alice:secret@cache.internal:6380/3")
	if err != nil {
		t.Fatalf("ParseURL(valkey://) unexpected error: %v", err)
	}

	if plain.Addr != "cache.internal:6380" || plain.Username != "alice" || plain.Password != "secret" || plain.DB != 3 {
		t.Fatalf("ParseURL(valkey://) = %#v", plain)
	}

	if plain.TLSConfig != nil {
		t.Fatalf("expected nil TLSConfig for valkey://, got %#v", plain.TLSConfig)
	}

	tlsOpts, err := ParseURL("VALKEYS://cache.internal:6380/1")
	if err != nil {
		t.Fatalf("ParseURL(VALKEYS://) unexpected error: %v", err)
	}

	if tlsOpts.Addr != "cache.internal:6380" || tlsOpts.DB != 1 || tlsOpts.TLSConfig == nil {
		t.Fatalf("ParseURL(VALKEYS://) = %#v", tlsOpts)
	}

	if tlsOpts.TLSConfig.ServerName != "cache.internal" {
		t.Fatalf("TLSConfig.ServerName = %q, want %q", tlsOpts.TLSConfig.ServerName, "cache.internal")
	}

	for _, invalid := range []string{
		"http://localhost:6379",
		"val\u212aey://localhost:6379",
		"valkey-unix:///tmp/valkey.sock",
		"",
	} {
		if opts, err := ParseURL(invalid); err == nil {
			t.Fatalf("ParseURL(%q) succeeded with %#v, want error", invalid, opts)
		}
	}
}

func TestConnectURLRejectsNilServerAndInvalidURLBeforeDial(t *testing.T) {
	ctx := context.Background()

	if _, err := ConnectURL(ctx, nil, "valkey://127.0.0.1:6379"); err == nil {
		t.Fatal("expected error when server is nil")
	}

	server := runtime.NewServer()
	defer server.Close()

	if _, err := ConnectURL(ctx, server, "http://127.0.0.1:6379"); err == nil {
		t.Fatal("expected error when URL scheme is invalid")
	}
}

func TestParseURLRedactsCredentialsFromErrors(t *testing.T) {
	_, err := ParseURL("http://alice:super-secret-pass@127.0.0.1:6379/0")
	if err == nil {
		t.Fatal("expected error for unsupported scheme")
	}
	if strings.Contains(err.Error(), "super-secret-pass") || strings.Contains(err.Error(), "alice") {
		t.Fatalf("error leaked URL credentials: %v", err)
	}
}
