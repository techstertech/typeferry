package httptransport

import (
	"fmt"
	"net/http"
	"strings"
)

const (
	// DefaultXContentTypeOptions prevents browser MIME-type sniffing.
	DefaultXContentTypeOptions = "nosniff"
	// DefaultXFrameOptions blocks framing by any origin.
	DefaultXFrameOptions = "DENY"
	// DefaultReferrerPolicy strips paths on cross-origin navigation.
	DefaultReferrerPolicy = "strict-origin-when-cross-origin"
	// DefaultPermissionsPolicy disables sensitive browser device APIs by default.
	DefaultPermissionsPolicy = "accelerometer=(), camera=(), geolocation=(), gyroscope=(), magnetometer=(), microphone=(), payment=(), usb=()"
	// DefaultStrictTransportSecurity enforces HTTPS for 1 year without subdomains or preload.
	DefaultStrictTransportSecurity = "max-age=31536000"
	// DefaultAPIContentSecurityPolicy locks down API/RPC HTTP responses.
	DefaultAPIContentSecurityPolicy = "default-src 'none'; frame-ancestors 'none'"
)

// SecurityHeadersOptions configures HTTP security headers emitted by Handler.
//
// Baseline defensive headers (X-Content-Type-Options, X-Frame-Options,
// Referrer-Policy, Permissions-Policy) default to enabled in every environment.
// Strict-Transport-Security and Content-Security-Policy default to enabled in
// production environments unless disabled or explicitly enabled. Invalid control
// characters in custom header values panic during New().
type SecurityHeadersOptions struct {
	DisableXContentTypeOptions     bool
	XContentTypeOptions            string
	DisableXFrameOptions           bool
	XFrameOptions                  string
	DisableReferrerPolicy          bool
	ReferrerPolicy                 string
	DisablePermissionsPolicy       bool
	PermissionsPolicy              string
	DisableStrictTransportSecurity bool
	EnableStrictTransportSecurity  bool
	StrictTransportSecurity        string
	DisableContentSecurityPolicy   bool
	EnableContentSecurityPolicy    bool
	ContentSecurityPolicy          string
}

type securityHeader struct {
	name  string
	value string
}

func validateSecurityHeaderValue(name, raw string) string {
	for i := 0; i < len(raw); i++ {
		b := raw[i]
		if b < 0x20 || b > 0x7E {
			panic(fmt.Sprintf("httptransport: invalid %s header value: only printable ASCII characters are allowed", name))
		}
	}
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		panic(fmt.Sprintf("httptransport: invalid %s header value: must not be empty", name))
	}
	return trimmed
}

func resolveBaselineHeader(disabled bool, override, fallback, name string) (securityHeader, bool) {
	if disabled {
		return securityHeader{}, false
	}
	if override != "" {
		return securityHeader{name: name, value: validateSecurityHeaderValue(name, override)}, true
	}
	return securityHeader{name: name, value: fallback}, true
}

func resolveGatedHeader(disabled, enabled bool, override, fallback, name string, isProduction bool) (securityHeader, bool) {
	if disabled {
		return securityHeader{}, false
	}
	if override != "" {
		return securityHeader{name: name, value: validateSecurityHeaderValue(name, override)}, true
	}
	if !enabled && !isProduction {
		return securityHeader{}, false
	}
	return securityHeader{name: name, value: fallback}, true
}

func resolveSecurityHeaders(disableAll bool, opts *SecurityHeadersOptions, isProduction bool) []securityHeader {
	if disableAll {
		return nil
	}
	var cfg SecurityHeadersOptions
	if opts != nil {
		cfg = *opts
	}
	var resolved []securityHeader
	if h, ok := resolveBaselineHeader(cfg.DisableXContentTypeOptions, cfg.XContentTypeOptions, DefaultXContentTypeOptions, "X-Content-Type-Options"); ok {
		resolved = append(resolved, h)
	}
	if h, ok := resolveBaselineHeader(cfg.DisableXFrameOptions, cfg.XFrameOptions, DefaultXFrameOptions, "X-Frame-Options"); ok {
		resolved = append(resolved, h)
	}
	if h, ok := resolveBaselineHeader(cfg.DisableReferrerPolicy, cfg.ReferrerPolicy, DefaultReferrerPolicy, "Referrer-Policy"); ok {
		resolved = append(resolved, h)
	}
	if h, ok := resolveBaselineHeader(cfg.DisablePermissionsPolicy, cfg.PermissionsPolicy, DefaultPermissionsPolicy, "Permissions-Policy"); ok {
		resolved = append(resolved, h)
	}
	if h, ok := resolveGatedHeader(cfg.DisableStrictTransportSecurity, cfg.EnableStrictTransportSecurity, cfg.StrictTransportSecurity, DefaultStrictTransportSecurity, "Strict-Transport-Security", isProduction); ok {
		resolved = append(resolved, h)
	}
	if h, ok := resolveGatedHeader(cfg.DisableContentSecurityPolicy, cfg.EnableContentSecurityPolicy, cfg.ContentSecurityPolicy, DefaultAPIContentSecurityPolicy, "Content-Security-Policy", isProduction); ok {
		resolved = append(resolved, h)
	}
	return resolved
}

func applySecurityHeaders(response http.ResponseWriter, headers []securityHeader) {
	if len(headers) == 0 {
		return
	}
	target := response.Header()
	for _, header := range headers {
		if len(target.Values(header.name)) == 0 {
			target.Set(header.name, header.value)
		}
	}
}
