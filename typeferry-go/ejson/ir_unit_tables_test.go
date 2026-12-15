package ejson

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

type irEjsonTable struct {
	Operation string `json:"operation"`
	Cases     []struct {
		Name        string       `json:"name"`
		Canonical   bool         `json:"canonical"`
		Value       fixtureValue `json:"value"`
		Encoded     string       `json:"encoded"`
		CustomTypes []string     `json:"customTypes"`
	} `json:"cases"`
}

func TestIRUnitTableEJSON(t *testing.T) {
	paths, err := filepath.Glob("../../docs/conformance/specs/unit/ejson/*.ir.json")
	if err != nil {
		t.Fatal(err)
	}
	if len(paths) == 0 {
		t.Fatal("no EJSON IR unit tables found")
	}

	for _, path := range paths {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var table irEjsonTable
		if err := json.Unmarshal(data, &table); err != nil {
			t.Fatal(err)
		}
		switch table.Operation {
		case "ejson.roundtrip":
			for _, tc := range table.Cases {
				t.Run(tc.Name, func(t *testing.T) {
					codec := NewCodec()
					for _, typeName := range tc.CustomTypes {
						name := typeName
						if err := codec.RegisterType(name, func(value Value) (Value, error) {
							return Custom(name, value), nil
						}); err != nil {
							t.Fatal(err)
						}
					}
					native := rehydrate(t, tc.Value)
					encoded, err := codec.Stringify(native, tc.Canonical)
					if err != nil {
						t.Fatal(err)
					}
					if encoded != tc.Encoded {
						t.Fatalf("encode = %q, want %q", encoded, tc.Encoded)
					}
					decoded, err := codec.Parse(tc.Encoded)
					if err != nil {
						t.Fatal(err)
					}
					reencoded, err := codec.Stringify(decoded, tc.Canonical)
					if err != nil {
						t.Fatal(err)
					}
					if reencoded != tc.Encoded {
						t.Fatalf("roundtrip = %q, want %q", reencoded, tc.Encoded)
					}
				})
			}
		case "ejson.parse_error":
			for _, tc := range table.Cases {
				t.Run(tc.Name, func(t *testing.T) {
					codec := NewCodec()
					if _, err := codec.Parse(tc.Encoded); err == nil {
						t.Fatalf("expected parse error for %s", tc.Name)
					}
				})
			}
		default:
			t.Fatalf("unexpected operation %q", table.Operation)
		}
	}
}
