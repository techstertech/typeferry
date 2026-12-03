package runtime

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

type irRoomNameTable struct {
	Operation string `json:"operation"`
	Cases     []struct {
		Name     string `json:"name"`
		Channel  string `json:"channel"`
		Event    string `json:"event"`
		Expected string `json:"expected"`
	} `json:"cases"`
}

func TestIRUnitTablesRoomName(t *testing.T) {
	paths, err := filepath.Glob("../../docs/conformance/specs/unit/room-name/*.ir.json")
	if err != nil {
		t.Fatal(err)
	}
	if len(paths) == 0 {
		t.Fatal("no room-name IR unit tables found")
	}

	for _, path := range paths {
		data, err := os.ReadFile(path)
		if err != nil {
			t.Fatal(err)
		}
		var table irRoomNameTable
		if err := json.Unmarshal(data, &table); err != nil {
			t.Fatal(err)
		}
		if table.Operation != "room_name.format" {
			t.Fatalf("unexpected operation %q", table.Operation)
		}

		for _, tc := range table.Cases {
			t.Run(tc.Name, func(t *testing.T) {
				got := roomName(tc.Channel, tc.Event)
				if got != tc.Expected {
					t.Fatalf("roomName(%q, %q) = %q, want %q", tc.Channel, tc.Event, got, tc.Expected)
				}
			})
		}
	}
}
