package auth

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"time"
)

const (
	// #nosec G101 -- public Google OAuth2 token endpoint URL, not a credential.
	googleTokenEndpoint       = "https://oauth2.googleapis.com/token"
	googleJWKSEndpoint        = "https://www.googleapis.com/oauth2/v3/certs"
	maxOAuthResponseBytes     = 1 << 20
	maxRSAKeyBits             = 8192
	googleClockSkew           = 60 * time.Second
	defaultJWKSCacheTTL       = 5 * time.Minute
	jwksForcedRefreshCooldown = 30 * time.Second
)

type GoogleConfig struct {
	ClientID      string
	ClientSecret  string
	RedirectURI   string
	TokenEndpoint string
	JWKSEndpoint  string
}

type GoogleUser struct {
	ProviderID    string
	Provider      string
	Email         string
	EmailVerified bool
	Name          string
	Picture       string
	Raw           map[string]any
}

type GoogleProvider struct {
	config        GoogleConfig
	client        *http.Client
	jwksMu        sync.Mutex
	cachedKeys    []googleKey
	jwksExpiresAt time.Time
	jwksFetchedAt time.Time
}

type googleKey struct {
	ID        string `json:"kid"`
	Type      string `json:"kty"`
	Use       string `json:"use"`
	Algorithm string `json:"alg"`
	Modulus   string `json:"n"`
	Exponent  string `json:"e"`
}

func NewGoogleProvider(config GoogleConfig, client *http.Client) *GoogleProvider {
	if config.RedirectURI == "" {
		config.RedirectURI = "postmessage"
	}
	if config.TokenEndpoint == "" {
		config.TokenEndpoint = googleTokenEndpoint
	}
	if config.JWKSEndpoint == "" {
		config.JWKSEndpoint = googleJWKSEndpoint
	}
	if client == nil {
		client = &http.Client{
			Timeout: 10 * time.Second,
			CheckRedirect: func(_ *http.Request, _ []*http.Request) error {
				return errors.New("redirects are not allowed")
			},
		}
	}
	return &GoogleProvider{config: config, client: client}
}

func (provider *GoogleProvider) ExchangeCode(ctx context.Context, code string) (GoogleUser, error) {
	if code == "" || provider.config.ClientID == "" {
		return GoogleUser{}, errors.New("Google code and client ID are required")
	}
	form := url.Values{
		"code":          {code},
		"client_id":     {provider.config.ClientID},
		"client_secret": {provider.config.ClientSecret},
		"redirect_uri":  {provider.config.RedirectURI},
		"grant_type":    {"authorization_code"},
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, provider.config.TokenEndpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return GoogleUser{}, err
	}
	request.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	var exchange struct {
		IDToken string `json:"id_token"`
	}
	if _, err := provider.fetchJSON(request, &exchange); err != nil {
		return GoogleUser{}, err
	}
	if exchange.IDToken == "" {
		return GoogleUser{}, errors.New("Google OAuth response missing id_token")
	}
	keys, err := provider.getJWKS(ctx, false)
	if err != nil {
		return GoogleUser{}, err
	}
	claims, err := verifyGoogleToken(exchange.IDToken, provider.config.ClientID, keys, time.Now())
	if err != nil && errors.Is(err, errGoogleSigningKeyNotFound) {
		if refreshed, refreshErr := provider.getJWKS(ctx, true); refreshErr == nil {
			claims, err = verifyGoogleToken(exchange.IDToken, provider.config.ClientID, refreshed, time.Now())
		}
	}
	if err != nil {
		return GoogleUser{}, err
	}
	user := GoogleUser{ProviderID: stringClaim(claims, "sub"), Provider: "google", Email: stringClaim(claims, "email"),
		Name: stringClaim(claims, "name"), Picture: stringClaim(claims, "picture"), Raw: claims}
	user.EmailVerified, _ = claims["email_verified"].(bool)
	if user.ProviderID == "" {
		return GoogleUser{}, errors.New("Google ID token has no subject")
	}
	return user, nil
}

var errGoogleSigningKeyNotFound = errors.New("Google signing key was not found")

func (provider *GoogleProvider) getJWKS(ctx context.Context, forceRefresh bool) ([]googleKey, error) {
	provider.jwksMu.Lock()
	defer provider.jwksMu.Unlock()

	now := time.Now()
	if !forceRefresh && len(provider.cachedKeys) > 0 && now.Before(provider.jwksExpiresAt) {
		return provider.cachedKeys, nil
	}
	if forceRefresh && !provider.jwksFetchedAt.IsZero() && now.Sub(provider.jwksFetchedAt) < jwksForcedRefreshCooldown && len(provider.cachedKeys) > 0 {
		return provider.cachedKeys, nil
	}

	keyRequest, err := http.NewRequestWithContext(ctx, http.MethodGet, provider.config.JWKSEndpoint, nil)
	if err != nil {
		return nil, err
	}
	var payload struct {
		Keys []googleKey `json:"keys"`
	}
	headers, err := provider.fetchJSON(keyRequest, &payload)
	if err != nil {
		return nil, err
	}
	ttl := parseJWKSMaxAge(headers.Get("Cache-Control"))
	provider.cachedKeys = payload.Keys
	provider.jwksFetchedAt = now
	provider.jwksExpiresAt = now.Add(ttl)
	return provider.cachedKeys, nil
}

func parseJWKSMaxAge(cacheControl string) time.Duration {
	if cacheControl == "" {
		return defaultJWKSCacheTTL
	}
	for _, part := range strings.Split(cacheControl, ",") {
		trimmed := strings.TrimSpace(part)
		if strings.EqualFold(trimmed, "no-store") || strings.EqualFold(trimmed, "no-cache") {
			return 0
		}
		if len(trimmed) > 8 && strings.EqualFold(trimmed[:8], "max-age=") {
			if seconds, err := strconv.Atoi(strings.TrimSpace(trimmed[8:])); err == nil && seconds >= 0 {
				return time.Duration(seconds) * time.Second
			}
		}
	}
	return defaultJWKSCacheTTL
}

func (provider *GoogleProvider) fetchJSON(request *http.Request, target any) (http.Header, error) {
	response, err := provider.client.Do(request)
	if err != nil {
		return nil, err
	}
	defer response.Body.Close()
	if response.StatusCode < 200 || response.StatusCode >= 300 {
		return nil, fmt.Errorf("Google OAuth HTTP %d", response.StatusCode)
	}
	body, err := io.ReadAll(io.LimitReader(response.Body, maxOAuthResponseBytes+1))
	if err != nil {
		return nil, err
	}
	if len(body) > maxOAuthResponseBytes {
		return nil, errors.New("Google OAuth response is oversized")
	}
	decoder := json.NewDecoder(bytes.NewReader(body))
	if err := decoder.Decode(target); err != nil {
		return nil, err
	}
	var extra any
	if err := decoder.Decode(&extra); err != io.EOF {
		return nil, errors.New("Google OAuth response is oversized or has trailing data")
	}
	return response.Header, nil
}

func verifyGoogleToken(token, audience string, keys []googleKey, now time.Time) (map[string]any, error) {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return nil, errors.New("invalid Google ID token")
	}
	headerBytes, err := base64.RawURLEncoding.DecodeString(parts[0])
	if err != nil {
		return nil, err
	}
	var header struct {
		Algorithm string `json:"alg"`
		KeyID     string `json:"kid"`
	}
	if err := json.Unmarshal(headerBytes, &header); err != nil || header.Algorithm != "RS256" || header.KeyID == "" {
		return nil, errors.New("unsupported Google ID token header")
	}
	var selected *rsa.PublicKey
	for _, key := range keys {
		if key.ID != header.KeyID || key.Type != "RSA" || key.Algorithm != "RS256" || (key.Use != "" && key.Use != "sig") {
			continue
		}
		modulus, err := base64.RawURLEncoding.DecodeString(key.Modulus)
		if err != nil {
			return nil, err
		}
		exponent, err := base64.RawURLEncoding.DecodeString(key.Exponent)
		if err != nil {
			return nil, err
		}
		n := new(big.Int).SetBytes(modulus)
		e := new(big.Int).SetBytes(exponent)
		if n.BitLen() < 2048 || n.BitLen() > maxRSAKeyBits || !e.IsInt64() || e.Sign() <= 0 || e.Int64() > 1<<31-1 {
			return nil, errors.New("invalid Google signing key")
		}
		selected = &rsa.PublicKey{N: n, E: int(e.Int64())}
		break
	}
	if selected == nil {
		return nil, errGoogleSigningKeyNotFound
	}
	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	if err != nil {
		return nil, err
	}
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	if err := rsa.VerifyPKCS1v15(selected, crypto.SHA256, digest[:], signature); err != nil {
		return nil, err
	}
	body, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, err
	}
	var claims map[string]any
	if err := json.Unmarshal(body, &claims); err != nil || claims == nil {
		return nil, errors.New("invalid Google ID token claims")
	}
	issuer := stringClaim(claims, "iss")
	if issuer != "accounts.google.com" && issuer != "https://accounts.google.com" {
		return nil, errors.New("invalid Google issuer")
	}
	if !matchesGoogleAudience(claims, audience) {
		return nil, errors.New("invalid Google audience")
	}
	nowUnix := now.Unix()
	skew := int64(googleClockSkew / time.Second)
	expiry, ok := numberClaim(claims, "exp")
	if !ok || nowUnix >= expiry {
		return nil, errors.New("expired Google ID token")
	}
	if _, hasNbf := claims["nbf"]; hasNbf {
		notBefore, nbfOK := numberClaim(claims, "nbf")
		if !nbfOK || notBefore > nowUnix+skew {
			return nil, errors.New("Google ID token not yet valid")
		}
	}
	issued, ok := numberClaim(claims, "iat")
	if !ok || issued > nowUnix+skew {
		return nil, errors.New("invalid Google issuance time")
	}
	return claims, nil
}

func matchesGoogleAudience(claims map[string]any, expectedAudience string) bool {
	if expectedAudience == "" {
		return false
	}
	if aud, ok := claims["aud"].(string); ok {
		if aud != expectedAudience {
			return false
		}
	} else if audList, ok := claims["aud"].([]any); ok {
		matched := false
		for _, item := range audList {
			if s, ok := item.(string); ok && s == expectedAudience {
				matched = true
				break
			}
		}
		if !matched {
			return false
		}
		if azp := stringClaim(claims, "azp"); azp != expectedAudience {
			return false
		}
	} else {
		return false
	}
	if azp, hasAzp := claims["azp"]; hasAzp {
		azpStr, ok := azp.(string)
		if !ok || azpStr != expectedAudience {
			return false
		}
	}
	return true
}

func stringClaim(claims map[string]any, name string) string {
	value, _ := claims[name].(string)
	return value
}

func numberClaim(claims map[string]any, name string) (int64, bool) {
	value, ok := claims[name].(float64)
	if !ok || value != float64(int64(value)) {
		return 0, false
	}
	return int64(value), true
}
