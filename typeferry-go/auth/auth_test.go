package auth

import (
	"strings"
	"testing"
	"time"
)

func testConfig() Config {
	return Config{Secret: []byte("test-secret"), Algorithm: HS256, AccessTokenExpiry: 15 * time.Minute, RefreshTokenExpiry: 14 * 24 * time.Hour, RotationGracePeriod: 15 * time.Second}
}

func TestAccessTokenSigningAndVerification(t *testing.T) {
	config := testConfig()
	issued := time.Unix(1_700_000_000, 0)
	payload := AccessTokenPayload{UserID: "user", SessionID: "session", IssuedAt: issued.Unix(), ExpiresAt: issued.Add(15 * time.Minute).Unix(), Claims: map[string]any{"scope": "write"}}
	token, err := SignAccessToken(payload, config)
	if err != nil {
		t.Fatal(err)
	}
	for _, input := range []string{token, "Bearer " + token} {
		decoded, err := VerifyAccessToken(input, config, issued.Add(time.Minute))
		if err != nil || decoded.UserID != payload.UserID || decoded.SessionID != payload.SessionID || decoded.Claims["scope"] != "write" {
			t.Fatalf("verify = %#v, %v", decoded, err)
		}
	}
	parts := strings.Split(token, ".")
	parts[1] = parts[1][:len(parts[1])-1] + "x"
	if _, err := VerifyAccessToken(strings.Join(parts, "."), config, issued); err == nil {
		t.Fatal("tampered token accepted")
	}
	if _, err := VerifyAccessToken(token, config, issued.Add(16*time.Minute)); err == nil {
		t.Fatal("expired token accepted")
	}
	if _, err := VerifyAccessToken(token, config, issued.Add(-time.Second)); err == nil {
		t.Fatal("future token accepted")
	}
}

func TestSessionRotationGraceAndFamilyRevocation(t *testing.T) {
	config := testConfig()
	now := time.Unix(1_700_000_000, 0)
	manager, err := NewInMemorySessionManager(config, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	first, err := manager.CreateSession("user", nil)
	if err != nil {
		t.Fatal(err)
	}
	second, err := manager.RefreshSession(first.RefreshToken, nil)
	if err != nil || second.RefreshToken == first.RefreshToken {
		t.Fatalf("rotate = %#v, %v", second, err)
	}
	now = now.Add(10 * time.Second)
	grace, err := manager.RefreshSession(first.RefreshToken, nil)
	if err != nil || grace.RefreshToken != second.RefreshToken {
		t.Fatalf("grace = %#v, %v", grace, err)
	}
	now = now.Add(6 * time.Second)
	if _, err := manager.RefreshSession(first.RefreshToken, nil); err == nil {
		t.Fatal("replay after grace accepted")
	}
	if _, err := manager.RefreshSession(second.RefreshToken, nil); err == nil {
		t.Fatal("replayed family remained active")
	}
	if sessions := manager.UserSessions("user"); len(sessions) != 0 {
		t.Fatalf("sessions = %v", sessions)
	}
}

func TestSupportedAlgorithmsAndSessionRevocation(t *testing.T) {
	for _, algorithm := range []Algorithm{HS256, HS384, HS512} {
		config := testConfig()
		config.Algorithm = algorithm
		manager, err := NewInMemorySessionManager(config, nil)
		if err != nil {
			t.Fatal(err)
		}
		first, err := manager.CreateSession("user", &DeviceInfo{IP: "192.0.2.1"})
		if err != nil {
			t.Fatal(err)
		}
		if _, err := VerifyAccessToken(first.AccessToken, config, time.Now()); err != nil {
			t.Fatal(err)
		}
		session, ok := manager.SessionFor(first.RefreshToken)
		if !ok || session.DeviceInfo.IP != "192.0.2.1" {
			t.Fatal("created session not found")
		}
		if !manager.RevokeSession(session.ID) {
			t.Fatal("session was not revoked")
		}
		if _, err := manager.RefreshSession(first.RefreshToken, nil); err == nil {
			t.Fatal("revoked session refreshed")
		}
		if removed := manager.Cleanup(); removed != 1 {
			t.Fatalf("cleanup removed %d sessions", removed)
		}
	}
}

func TestGraceReuseRejectsSupersededAndExpiredReplacement(t *testing.T) {
	config := testConfig()
	now := time.Unix(1_700_000_000, 0)
	manager, err := NewInMemorySessionManager(config, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	first, err := manager.CreateSession("user", nil)
	if err != nil {
		t.Fatal(err)
	}
	second, err := manager.RefreshSession(first.RefreshToken, nil)
	if err != nil {
		t.Fatal(err)
	}
	// Rotate second -> third while still within first's grace period.
	now = now.Add(5 * time.Second)
	if _, err := manager.RefreshSession(second.RefreshToken, nil); err != nil {
		t.Fatal(err)
	}
	// Attempting grace reuse on first after second was already rotated must fail!
	if _, err := manager.RefreshSession(first.RefreshToken, nil); err == nil {
		t.Fatal("grace reuse minted token for already-superseded replacement")
	}

	// Expired replacement inside grace window also fails.
	shortConfig := testConfig()
	shortConfig.RefreshTokenExpiry = 5 * time.Second
	shortConfig.RotationGracePeriod = 15 * time.Second
	now2 := time.Unix(1_700_000_000, 0)
	m2, err := NewInMemorySessionManager(shortConfig, func() time.Time { return now2 })
	if err != nil {
		t.Fatal(err)
	}
	s1, err := m2.CreateSession("u2", nil)
	if err != nil {
		t.Fatal(err)
	}
	now2 = now2.Add(4 * time.Second)
	_, err = m2.RefreshSession(s1.RefreshToken, nil)
	if err != nil {
		t.Fatal(err)
	}
	// Advance past s1/s2 expiry? Wait: make s2 expire earlier manually or keep s1 expiry extended so only replacement expired.
	m2.mu.Lock()
	m2.sessions[s1.RefreshToken].Expiration = now2.Add(20 * time.Second)
	m2.sessions[m2.sessions[s1.RefreshToken].ReplacedBy].Expiration = now2.Add(1 * time.Second)
	m2.mu.Unlock()
	now2 = now2.Add(2 * time.Second)
	if _, err := m2.RefreshSession(s1.RefreshToken, nil); err == nil {
		t.Fatal("grace reuse accepted expired replacement session")
	}

	// Multi-hop family revocation: s0 -> s1 -> s2; replaying s0 within grace must revoke s2 too.
	hopNow := time.Unix(1_700_000_000, 0)
	hm, err := NewInMemorySessionManager(Config{
		Secret:              []byte("0123456789abcdef0123456789abcdef"),
		Algorithm:           HS256,
		AccessTokenExpiry:   time.Minute,
		RefreshTokenExpiry:  time.Hour,
		RotationGracePeriod: 30 * time.Second,
	}, func() time.Time { return hopNow })
	if err != nil {
		t.Fatal(err)
	}
	hs0, _ := hm.CreateSession("u-hop", nil)
	hs1, _ := hm.RefreshSession(hs0.RefreshToken, nil)
	hs2, _ := hm.RefreshSession(hs1.RefreshToken, nil)
	if _, err := hm.RefreshSession(hs0.RefreshToken, nil); err == nil {
		t.Fatal("expected multi-hop replay within grace to fail")
	}
	if _, err := hm.RefreshSession(hs2.RefreshToken, nil); err == nil {
		t.Fatal("expected descendant session s2 to be revoked after s0 replay")
	}
}

func TestRevokeRotatedSessionRevokesFamilyAndBoundsCapacity(t *testing.T) {
	config := testConfig()
	now := time.Unix(1_700_000_000, 0)
	manager, err := NewInMemorySessionManager(config, func() time.Time { return now })
	if err != nil {
		t.Fatal(err)
	}
	first, err := manager.CreateSession("user", nil)
	if err != nil {
		t.Fatal(err)
	}
	firstSession, ok := manager.SessionFor(first.RefreshToken)
	if !ok {
		t.Fatal("missing initial session")
	}
	second, err := manager.RefreshSession(first.RefreshToken, nil)
	if err != nil {
		t.Fatal(err)
	}
	if !manager.RevokeSession(firstSession.ID) {
		t.Fatal("expected RevokeSession on rotated session to succeed")
	}
	if _, err := manager.RefreshSession(second.RefreshToken, nil); err == nil {
		t.Fatal("expected rotated successor session to be revoked with its family")
	}

	for i := range maxInMemorySessions + 25 {
		if _, err := manager.CreateSession("flood-user", nil); err != nil {
			t.Fatal(err)
		}
		if i%1000 == 0 {
			now = now.Add(time.Millisecond)
		}
	}
	manager.mu.Lock()
	count := len(manager.sessions)
	manager.mu.Unlock()
	if count > maxInMemorySessions {
		t.Fatalf("sessions count = %d, exceeded max %d", count, maxInMemorySessions)
	}
}
