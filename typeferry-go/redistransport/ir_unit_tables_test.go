package redistransport

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"testing"
)

type irRedisTable struct {
	Operation string            `json:"operation"`
	Cases     []json.RawMessage `json:"cases"`
}

func TestIRUnitTablesRedisCodec(t *testing.T) {
	paths, err := filepath.Glob("../../docs/conformance/specs/unit/redis-codec/*.ir.json")
	if err != nil {
		t.Fatal(err)
	}
	if len(paths) == 0 {
		t.Fatal("no Redis codec IR unit tables found")
	}

	for _, path := range paths {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var table irRedisTable
		if err := json.Unmarshal(data, &table); err != nil {
			t.Fatal(err)
		}

		for _, rawCase := range table.Cases {
			switch table.Operation {
			case "redis.publish":
				var tc struct {
					Name                   string         `json:"name"`
					Event                  string         `json:"event"`
					Channel                string         `json:"channel"`
					Message                string         `json:"message"`
					ExcludeUUID            string         `json:"excludeUuid"`
					SigningSecret          string         `json:"signingSecret"`
					ExpectedRedisChannel   string         `json:"expectedRedisChannel"`
					ExpectedPayloadDecoded map[string]any `json:"expectedPayloadDecoded"`
				}
				if err := json.Unmarshal(rawCase, &tc); err != nil {
					t.Fatal(err)
				}
				t.Run(tc.Name, func(t *testing.T) {
					channel, payload, err := PublishEnvelopeSigned(tc.Event, tc.Channel, tc.Message, tc.ExcludeUUID, tc.SigningSecret)
					if err != nil {
						t.Fatal(err)
					}
					var decoded map[string]any
					if err := json.Unmarshal([]byte(payload), &decoded); err != nil {
						t.Fatal(err)
					}
					if channel != tc.ExpectedRedisChannel || !reflect.DeepEqual(decoded, tc.ExpectedPayloadDecoded) {
						t.Fatalf("publish = (%q, %#v), want (%q, %#v)", channel, decoded, tc.ExpectedRedisChannel, tc.ExpectedPayloadDecoded)
					}
				})

			case "redis.parse":
				var tc struct {
					Name          string `json:"name"`
					Raw           string `json:"raw"`
					SigningSecret string `json:"signingSecret"`
					ExpectValid   bool   `json:"expectValid"`
					Expected      *struct {
						Channel     string  `json:"channel"`
						Event       string  `json:"event"`
						Message     string  `json:"message"`
						ExcludeUUID *string `json:"excludeUuid"`
					} `json:"expected"`
				}
				if err := json.Unmarshal(rawCase, &tc); err != nil {
					t.Fatal(err)
				}
				t.Run(tc.Name, func(t *testing.T) {
					env, err := ParseEnvelopeSigned(tc.Raw, tc.SigningSecret)
					if !tc.ExpectValid {
						if err == nil {
							t.Fatalf("expected parse failure for %q, got %#v", tc.Raw, env)
						}
						return
					}
					if err != nil {
						t.Fatalf("unexpected parse error: %v", err)
					}
					wantExclude := ""
					if tc.Expected.ExcludeUUID != nil {
						wantExclude = *tc.Expected.ExcludeUUID
					}
					if env.Channel != tc.Expected.Channel || env.Event != tc.Expected.Event || env.Message != tc.Expected.Message || env.ExcludeUUID != wantExclude {
						t.Fatalf("parsed = %#v, want %#v", env, tc.Expected)
					}
				})

			case "redis.signing_input":
				var tc struct {
					Name          string `json:"name"`
					Event         string `json:"event"`
					Channel       string `json:"channel"`
					Message       string `json:"message"`
					ExcludeUUID   string `json:"excludeUuid"`
					ExpectedInput string `json:"expectedInput"`
					SigningSecret string `json:"signingSecret"`
					ExpectedSig   string `json:"expectedSig"`
				}
				if err := json.Unmarshal(rawCase, &tc); err != nil {
					t.Fatal(err)
				}
				t.Run(tc.Name, func(t *testing.T) {
					gotInput := FormatSigningInput(tc.Event, tc.Channel, tc.Message, tc.ExcludeUUID)
					if gotInput != tc.ExpectedInput {
						t.Fatalf("signing input = %q, want %q", gotInput, tc.ExpectedInput)
					}
					if tc.SigningSecret != "" && tc.ExpectedSig != "" {
						_, payload, err := PublishEnvelopeSigned(tc.Event, tc.Channel, tc.Message, tc.ExcludeUUID, tc.SigningSecret)
						if err != nil {
							t.Fatal(err)
						}
						var decoded map[string]any
						if err := json.Unmarshal([]byte(payload), &decoded); err != nil {
							t.Fatal(err)
						}
						if decoded["sig"] != tc.ExpectedSig {
							t.Fatalf("sig = %v, want %q", decoded["sig"], tc.ExpectedSig)
						}
					}
				})

			case "redis.normalize_url":
				var tc struct {
					Name     string `json:"name"`
					Input    string `json:"input"`
					Expected string `json:"expected"`
				}
				if err := json.Unmarshal(rawCase, &tc); err != nil {
					t.Fatal(err)
				}
				t.Run(tc.Name, func(t *testing.T) {
					if got := NormalizeURL(tc.Input); got != tc.Expected {
						t.Fatalf("NormalizeURL(%q) = %q, want %q", tc.Input, got, tc.Expected)
					}
				})

			default:
				t.Fatalf("unsupported operation %q", table.Operation)
			}
		}
	}
}
