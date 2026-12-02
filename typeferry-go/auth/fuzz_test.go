package auth

import (
	"testing"
	"time"
)

func FuzzVerifyAndDecodeJWT(f *testing.F) {
	seeds := []string{
		"",
		"not-a-jwt",
		"a.b.c",
		"Bearer a.b.c",
		"eyJhbGciOiJub25lIn0.eyJ1c2VySWQiOiJ1MSJ9.",
		"eyJhbGciOiJIUzI1NiJ9.e30.invalid",
		"\x00\xff\xfe",
	}
	for _, seed := range seeds {
		f.Add(seed)
	}

	config := Config{
		Secret:            []byte("0123456789abcdef0123456789abcdef"),
		Algorithm:         HS256,
		AccessTokenExpiry: 15 * time.Minute,
	}
	now := time.Unix(1_700_000_000, 0)

	f.Fuzz(func(_ *testing.T, token string) {
		// Neither verification nor diagnostic decoding may panic on hostile input.
		_, _ = VerifyAccessToken(token, config, now)
		_, _ = DecodeAccessToken(token)
	})
}

func FuzzRefreshTokenCookie(f *testing.F) {
	seeds := []string{
		"",
		"tf_refresh=abc123",
		"tf_refresh=%ZZ; Path=/",
		"a=1; tf_refresh=token+with+plus%2Fslash",
		"tf_refresh=val\r\nSet-Cookie: evil=1",
	}
	for _, seed := range seeds {
		f.Add(seed)
	}

	options := CookieOptions{
		Name:       "tf_refresh",
		MaxAgeDays: 7,
	}

	f.Fuzz(func(t *testing.T, raw string) {
		_ = RefreshTokenFromCookieHeader(raw, options.Name)

		header := SetRefreshTokenCookie(raw, options, true)
		for i := 0; i < len(header); i++ {
			if header[i] == '\r' || header[i] == '\n' {
				t.Fatalf("cookie header contains CRLF for input %q: %q", raw, header)
			}
		}
	})
}
