package auth

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

type irAuthTable struct {
	Operation string            `json:"operation"`
	Cases     []json.RawMessage `json:"cases"`
}

func TestIRUnitTablesAuthPrimitives(t *testing.T) {
	paths, err := filepath.Glob("../../docs/conformance/specs/unit/auth-primitives/*.ir.json")
	if err != nil {
		t.Fatal(err)
	}
	if len(paths) == 0 {
		t.Fatal("no auth-primitives IR unit tables found")
	}

	for _, path := range paths {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var table irAuthTable
		if err := json.Unmarshal(data, &table); err != nil {
			t.Fatal(err)
		}

		for _, rawCase := range table.Cases {
			switch table.Operation {
			case "auth.cookie_extract":
				var tc struct {
					Name       string  `json:"name"`
					Header     string  `json:"header"`
					CookieName string  `json:"cookieName"`
					Expected   *string `json:"expected"`
				}
				if err := json.Unmarshal(rawCase, &tc); err != nil {
					t.Fatal(err)
				}
				t.Run(tc.Name, func(t *testing.T) {
					got := RefreshTokenFromCookieHeader(tc.Header, tc.CookieName)
					want := ""
					if tc.Expected != nil {
						want = *tc.Expected
					}
					if got != want {
						t.Fatalf("RefreshTokenFromCookieHeader = %q, want %q", got, want)
					}
				})

			case "auth.cookie_format":
				var tc struct {
					Name       string `json:"name"`
					Token      string `json:"token"`
					CookieName string `json:"cookieName"`
					MaxAgeDays int    `json:"maxAgeDays"`
					Secure     bool   `json:"secure"`
					SameSite   string `json:"sameSite"`
					Path       string `json:"path"`
					Expected   string `json:"expected"`
				}
				if err := json.Unmarshal(rawCase, &tc); err != nil {
					t.Fatal(err)
				}
				t.Run(tc.Name, func(t *testing.T) {
					secure := tc.Secure
					got := SetRefreshTokenCookie(tc.Token, CookieOptions{
						Name:       tc.CookieName,
						MaxAgeDays: tc.MaxAgeDays,
						Secure:     &secure,
						SameSite:   tc.SameSite,
						Path:       tc.Path,
					}, false)
					if got != tc.Expected {
						t.Fatalf("SetRefreshTokenCookie = %q, want %q", got, tc.Expected)
					}
				})

			case "auth.device_info":
				var tc struct {
					Name                    string `json:"name"`
					UserAgent               string `json:"userAgent"`
					ExpectedDeviceType      string `json:"expectedDeviceType"`
					ExpectedBrowserContains string `json:"expectedBrowserContains"`
					ExpectedOsContains      string `json:"expectedOsContains"`
				}
				if err := json.Unmarshal(rawCase, &tc); err != nil {
					t.Fatal(err)
				}
				t.Run(tc.Name, func(t *testing.T) {
					info := ParseDeviceInfo(map[string]string{"User-Agent": tc.UserAgent}, "127.0.0.1")
					if info.DeviceType != tc.ExpectedDeviceType {
						t.Fatalf("DeviceType = %q, want %q", info.DeviceType, tc.ExpectedDeviceType)
					}
					if tc.ExpectedBrowserContains != "" && !strings.Contains(info.Browser, tc.ExpectedBrowserContains) {
						t.Fatalf("Browser = %q, want substring %q", info.Browser, tc.ExpectedBrowserContains)
					}
					if tc.ExpectedOsContains != "" && !strings.Contains(info.OS, tc.ExpectedOsContains) {
						t.Fatalf("OS = %q, want substring %q", info.OS, tc.ExpectedOsContains)
					}
				})

			case "auth.jwt_roundtrip":
				var tc struct {
					Name                     string `json:"name"`
					UserID                   string `json:"userId"`
					SessionID                string `json:"sessionId"`
					SignSecret               string `json:"signSecret"`
					VerifySecret             string `json:"verifySecret"`
					SignAlg                  string `json:"signAlg"`
					VerifyAlg                string `json:"verifyAlg"`
					IatOffsetSec             int64  `json:"iatOffsetSec"`
					ExpOffsetSec             int64  `json:"expOffsetSec"`
					AccessTokenExpiryMinutes int    `json:"accessTokenExpiryMinutes"`
					PrefixBearer             bool   `json:"prefixBearer"`
					TamperPayload            bool   `json:"tamperPayload"`
					ExpectValid              bool   `json:"expectValid"`
				}
				if err := json.Unmarshal(rawCase, &tc); err != nil {
					t.Fatal(err)
				}
				t.Run(tc.Name, func(t *testing.T) {
					now := time.Now()
					expiryMin := tc.AccessTokenExpiryMinutes
					if expiryMin <= 0 {
						expiryMin = 15
					}
					token, err := SignAccessToken(AccessTokenPayload{
						UserID:    tc.UserID,
						SessionID: tc.SessionID,
						IssuedAt:  now.Unix() + tc.IatOffsetSec,
						ExpiresAt: now.Unix() + tc.ExpOffsetSec,
					}, Config{
						Secret:             []byte(tc.SignSecret),
						Algorithm:          Algorithm(tc.SignAlg),
						AccessTokenExpiry:  time.Duration(expiryMin) * time.Minute,
						RefreshTokenExpiry: 24 * time.Hour,
					})
					if err != nil {
						t.Fatal(err)
					}
					if tc.TamperPayload {
						parts := strings.Split(token, ".")
						replacement := "a"
						if strings.HasPrefix(parts[1], "a") {
							replacement = "b"
						}
						parts[1] = replacement + parts[1][1:]
						token = strings.Join(parts, ".")
					}
					if tc.PrefixBearer {
						token = "Bearer " + token
					}
					verified, err := VerifyAccessToken(token, Config{
						Secret:             []byte(tc.VerifySecret),
						Algorithm:          Algorithm(tc.VerifyAlg),
						AccessTokenExpiry:  time.Duration(expiryMin) * time.Minute,
						RefreshTokenExpiry: 24 * time.Hour,
					}, now)
					if !tc.ExpectValid {
						if err == nil {
							t.Fatalf("expected verification failure, got %#v", verified)
						}
						return
					}
					if err != nil {
						t.Fatalf("unexpected verification error: %v", err)
					}
					if verified.UserID != tc.UserID || verified.SessionID != tc.SessionID {
						t.Fatalf("verified = %#v, want user=%q session=%q", verified, tc.UserID, tc.SessionID)
					}
				})

			default:
				t.Fatalf("unsupported operation %q", table.Operation)
			}
		}
	}
}
