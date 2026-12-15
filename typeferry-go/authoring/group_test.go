package authoring

import (
	"context"
	"testing"
	"time"

	"github.com/leonardoventurini/typeferry/typeferry-go/ejson"
	"github.com/leonardoventurini/typeferry/typeferry-go/runtime"
)

func TestGroupRegistersNamesAndOverridesDefaults(t *testing.T) {
	server := runtime.NewServer()
	group := NewGroup("studio").ProtectedByDefault().CacheByDefault(time.Minute)
	calls := 0
	sharedCalls := 0
	name, err := group.Method("secret", func(_ context.Context, _ *runtime.Client, _ ejson.Value) (ejson.Value, error) {
		calls++
		return ejson.Int(int64(calls)), nil
	}, Options{})
	if err != nil || name != "studio.secret" {
		t.Fatalf("method %q: %v", name, err)
	}
	_, err = group.Method("public", func(_ context.Context, _ *runtime.Client, _ ejson.Value) (ejson.Value, error) {
		return ejson.Bool(true), nil
	}, Options{Public: true, NoCache: true, WireName: "public.ping"})
	if err != nil {
		t.Fatal(err)
	}
	_, err = group.Method("shared", func(_ context.Context, _ *runtime.Client, _ ejson.Value) (ejson.Value, error) {
		sharedCalls++
		return ejson.Int(int64(sharedCalls)), nil
	}, Options{Public: true})
	if err != nil {
		t.Fatal(err)
	}
	if err := group.Register(server); err != nil {
		t.Fatal(err)
	}
	if !server.HasMethod("studio.secret") || !server.HasMethod("public.ping") {
		t.Fatal("method names not registered")
	}
	client := runtime.NewClient("client")
	if _, err := server.Call(context.Background(), "studio.secret", ejson.Null(), client); err == nil {
		t.Fatal("protected default was bypassed")
	}
	if _, err := server.Call(context.Background(), "public.ping", ejson.Null(), client); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err := server.Call(context.Background(), "studio.shared", ejson.Null(), client); err != nil {
			t.Fatal(err)
		}
	}
	if sharedCalls != 1 {
		t.Fatalf("anonymous cached handler called %d times, want 1", sharedCalls)
	}

	client.SetAuthenticated(true)
	for index := 0; index < 2; index++ {
		if _, err := server.Call(context.Background(), "studio.secret", ejson.Null(), client); err != nil {
			t.Fatal(err)
		}
	}
	if calls != 2 {
		t.Fatalf("authenticated handler called %d times, want 2", calls)
	}

	var sensitiveEvents []runtime.MethodExecution
	server.OnMethodExecution(func(event runtime.MethodExecution) {
		sensitiveEvents = append(sensitiveEvents, event)
	})
	if _, err := group.Method("login", func(_ context.Context, _ *runtime.Client, _ ejson.Value) (ejson.Value, error) {
		return ejson.String("secret-token"), nil
	}, Options{Public: true, NoCache: true, Sensitive: true}); err != nil {
		t.Fatal(err)
	}
	if err := group.Register(server); err != nil {
		t.Fatal(err)
	}
	if _, err := server.Call(context.Background(), "studio.login", ejson.String("pw"), client); err != nil {
		t.Fatal(err)
	}
	if len(sensitiveEvents) == 0 {
		t.Fatal("expected telemetry event")
	}
	last := sensitiveEvents[len(sensitiveEvents)-1]
	pText, _ := last.Params.Text()
	rText, _ := last.Result.Text()
	if pText != runtime.RedactedMethodTelemetry || rText != runtime.RedactedMethodTelemetry {
		t.Fatalf("expected sensitive telemetry redaction, got params=%q result=%q", pText, rText)
	}
}
