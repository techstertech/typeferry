package auth

import (
	"strings"
	"testing"
)

func TestRefreshCookieRoundTrip(t *testing.T) {
	options := CookieOptions{Name: "refresh", MaxAgeDays: 14, SameSite: "Lax", Path: "/"}
	value := SetRefreshTokenCookie("part one;+", options, true)
	if !strings.Contains(value, "HttpOnly") || !strings.Contains(value, "Secure") || !strings.Contains(value, "Max-Age=1209600") {
		t.Fatalf("cookie = %q", value)
	}
	if got := RefreshTokenFromCookieHeader(value, options.Name); got != "part one;+" {
		t.Fatalf("token = %q", got)
	}
	clear := ClearRefreshTokenCookie(options, true)
	if !strings.Contains(clear, "Max-Age=0") {
		t.Fatalf("clear = %q", clear)
	}
}

func TestCookieOptionsValidationRejectsInjection(t *testing.T) {
	insecure := false
	invalidCases := []CookieOptions{
		{Name: "", Path: "/", SameSite: "Lax"},
		{Name: "bad;name", Path: "/", SameSite: "Lax"},
		{Name: "bad\r\nname", Path: "/", SameSite: "Lax"},
		{Name: "rt", Path: "/;Domain=evil.test", SameSite: "Lax"},
		{Name: "rt", Path: "relative", SameSite: "Lax"},
		{Name: "rt", Path: "/", SameSite: "Invalid"},
		{Name: "rt", Path: "/", SameSite: "None", Secure: &insecure},
		{Name: "rt", Path: "/", SameSite: "Lax", MaxAgeDays: -1},
	}
	for _, opts := range invalidCases {
		if err := opts.Validate(false); err == nil {
			t.Fatalf("expected Validate to fail for %+v", opts)
		}
	}
}
