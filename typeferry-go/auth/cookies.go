package auth

import (
	"errors"
	"net/http"
	"net/url"
	"strconv"
	"strings"
)

type CookieOptions struct {
	Name       string
	MaxAgeDays int
	Secure     *bool
	SameSite   string
	Path       string
}

func isValidCookieToken(name string) bool {
	if name == "" {
		return false
	}
	for i := 0; i < len(name); i++ {
		b := name[i]
		if (b >= '0' && b <= '9') || (b >= 'A' && b <= 'Z') || (b >= 'a' && b <= 'z') {
			continue
		}
		switch b {
		case '!', '#', '$', '%', '&', '\'', '*', '+', '-', '.', '^', '_', '`', '|', '~':
			continue
		default:
			return false
		}
	}
	return true
}

func isValidCookiePath(path string) bool {
	if path == "" || path[0] != '/' {
		return false
	}
	for i := 0; i < len(path); i++ {
		b := path[i]
		if b < 0x20 || b > 0x7E || b == ';' {
			return false
		}
	}
	return true
}

// Validate checks that CookieOptions satisfies RFC 6265 attribute safety.
func (options CookieOptions) Validate(production bool) error {
	if !isValidCookieToken(options.Name) {
		return errors.New("cookie name must be a non-empty RFC 6265 token")
	}
	if options.MaxAgeDays < 0 {
		return errors.New("cookie MaxAgeDays must be non-negative")
	}
	secure, sameSite, path := options.resolved(production)
	if !isValidCookiePath(path) {
		return errors.New("cookie path must start with '/' and contain only printable ASCII without ';'")
	}
	switch sameSite {
	case "Strict", "Lax", "None":
	default:
		return errors.New("cookie SameSite must be Strict, Lax, or None")
	}
	if sameSite == "None" && !secure {
		return errors.New("cookie SameSite=None requires Secure")
	}
	return nil
}

func (options CookieOptions) resolved(production bool) (bool, string, string) {
	secure := production
	if options.Secure != nil {
		secure = *options.Secure
	}
	sameSite := options.SameSite
	if sameSite == "" {
		sameSite = "Lax"
	}
	path := options.Path
	if path == "" {
		path = "/"
	}
	return secure, sameSite, path
}

// SetRefreshTokenCookie formats the refresh token as a Set-Cookie header value.
func SetRefreshTokenCookie(token string, options CookieOptions, production bool) string {
	if err := options.Validate(production); err != nil {
		panic("auth: " + err.Error())
	}
	secure, sameSite, path := options.resolved(production)
	parts := []string{options.Name + "=" + encodeCookie(token), "HttpOnly", "Path=" + path,
		"Max-Age=" + strconv.Itoa(options.MaxAgeDays*86400), "SameSite=" + sameSite}
	if secure {
		parts = append(parts, "Secure")
	}
	return strings.Join(parts, "; ")
}

func ClearRefreshTokenCookie(options CookieOptions, production bool) string {
	if err := options.Validate(production); err != nil {
		panic("auth: " + err.Error())
	}
	secure, sameSite, path := options.resolved(production)
	parts := []string{options.Name + "=", "HttpOnly", "Path=" + path, "Max-Age=0", "SameSite=" + sameSite}
	if secure {
		parts = append(parts, "Secure")
	}
	return strings.Join(parts, "; ")
}

func RefreshTokenFromCookieHeader(header, name string) string {
	request := &http.Request{Header: http.Header{"Cookie": {header}}}
	cookie, err := request.Cookie(name)
	if err != nil {
		return ""
	}
	value, err := url.QueryUnescape(strings.ReplaceAll(cookie.Value, "+", "%2B"))
	if err != nil {
		return ""
	}
	return value
}

func encodeCookie(value string) string {
	var result strings.Builder
	for _, byteValue := range []byte(value) {
		if byteValue >= 'A' && byteValue <= 'Z' || byteValue >= 'a' && byteValue <= 'z' ||
			byteValue >= '0' && byteValue <= '9' || strings.ContainsRune("!'()*._~-", rune(byteValue)) {
			result.WriteByte(byteValue)
		} else {
			result.WriteByte('%')
			hex := "0123456789ABCDEF"
			result.WriteByte(hex[byteValue>>4])
			result.WriteByte(hex[byteValue&15])
		}
	}
	return result.String()
}
