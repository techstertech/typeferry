package redistransport

import (
	"context"
	"testing"

	"github.com/leonardoventurini/typeferry/typeferry-go/runtime"
)

type fakePublisher struct{ channel, payload string }

func (fake *fakePublisher) Publish(_ context.Context, channel, payload string) error {
	fake.channel, fake.payload = channel, payload
	return nil
}

// Cross-language Redis envelope encode, parse, and HMAC signing vectors are
// owned by `docs/conformance/specs/unit/redis-codec/*.ir.json` via
// `ir_unit_tables_test.go`. Tests here verify Adapter wiring.
func TestClusterAdapterPublishes(t *testing.T) {
	server := runtime.NewServer()
	fake := &fakePublisher{}
	adapter := New(server, fake)
	if err := adapter.Publish(context.Background(), "changed", "room", `{"t":"event"}`, "peer"); err != nil {
		t.Fatal(err)
	}
	if fake.channel != "events" {
		t.Fatalf("channel = %q", fake.channel)
	}
	route, err := ParseEnvelope(fake.payload)
	if err != nil || route.ExcludeUUID != "peer" {
		t.Fatalf("route = %#v, %v", route, err)
	}
}

func TestAdapterSigningEnforcement(t *testing.T) {
	const secret = "test-secret"
	server := runtime.NewServer()
	fake := &fakePublisher{}
	adapter := NewWithOptions(server, fake, Options{SigningSecret: secret})
	if err := adapter.Publish(context.Background(), "chat.message", "room-a", `{"t":"event"}`, "orig-1"); err != nil {
		t.Fatal(err)
	}
	if err := adapter.Receive(context.Background(), fake.payload); err != nil {
		t.Fatalf("adapter.Receive signed payload failed: %v", err)
	}
	if err := adapter.Receive(context.Background(), `{"event":"chat.message","channel":"room-a","message":"{}"}`); err == nil {
		t.Fatal("adapter.Receive should reject unsigned payload when SigningSecret is configured")
	}
}
