package auth

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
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

			default:
				t.Fatalf("unsupported operation %q", table.Operation)
			}
		}
	}
}
