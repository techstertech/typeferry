package runtime

import (
	"context"
	"errors"
	"fmt"
	"regexp"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/leonardoventurini/typeferry/typeferry-go/ejson"
	"github.com/leonardoventurini/typeferry/typeferry-go/protocol"
)

func TestValidationPrecedesMiddlewareAndHandler(t *testing.T) {
	server := NewServer()
	invoked := false
	err := server.AddMethod("validate", func(context.Context, *Client, ejson.Value) (ejson.Value, error) {
		invoked = true
		return ejson.Null(), nil
	}, MethodOptions{
		Validate: func(ejson.Value) (ejson.Value, []ValidationIssue) {
			return ejson.Null(), []ValidationIssue{{Path: []string{"name"}, Message: "required"}}
		},
		Middleware: []Middleware{func(_ context.Context, _ *Client, value ejson.Value) (ejson.Value, error) {
			invoked = true
			return value, nil
		}},
	})
	if err != nil {
		t.Fatal(err)
	}

	_, err = server.Call(context.Background(), "validate", ejson.Null(), NewClient("c1"))
	var validation *SchemaValidationError
	if !errors.As(err, &validation) {
		t.Fatalf("expected validation error, got %v", err)
	}
	if validation.Error() != "Invalid Params: name: required" {
		t.Fatal(validation)
	}
	if invoked {
		t.Fatal("validation invoked middleware or handler")
	}
}

func TestConcurrentCachedCallsShareInFlightResult(t *testing.T) {
	server := NewServer()
	started := make(chan struct{})
	release := make(chan struct{})
	calls := 0
	if err := server.AddMethod("slow", func(context.Context, *Client, ejson.Value) (ejson.Value, error) {
		calls++
		close(started)
		<-release
		return ejson.Int(7), nil
	}, MethodOptions{Cache: true}); err != nil {
		t.Fatal(err)
	}
	var group sync.WaitGroup
	for range 2 {
		group.Add(1)
		go func() {
			defer group.Done()
			value, err := server.Call(context.Background(), "slow", ejson.Int(1), nil)
			if err != nil {
				t.Error(err)
				return
			}
			if number, _ := value.Integer(); number != 7 {
				t.Errorf("result = %d", number)
			}
		}()
	}
	<-started
	close(release)
	group.Wait()
	if calls != 1 {
		t.Fatalf("handler called %d times", calls)
	}
}

func TestMiddlewareOrderAndExecutionContext(t *testing.T) {
	server := NewServer()
	client := NewClient("c1")
	client.SetContext(ejson.Object(ejson.Field{Key: "trace", Value: ejson.String("outer")}))
	var observed Execution
	err := server.AddMethod("calculate", func(ctx context.Context, _ *Client, value ejson.Value) (ejson.Value, error) {
		observed, _ = CurrentExecution(ctx)
		number, _ := value.Integer()
		return ejson.Int(number), nil
	}, MethodOptions{Middleware: []Middleware{
		func(_ context.Context, _ *Client, value ejson.Value) (ejson.Value, error) {
			number, _ := value.Integer()
			return ejson.Int(number + 1), nil
		},
		func(_ context.Context, _ *Client, value ejson.Value) (ejson.Value, error) {
			number, _ := value.Integer()
			return ejson.Int(number * 2), nil
		},
	}})
	if err != nil {
		t.Fatal(err)
	}

	result, err := server.Call(context.Background(), "calculate", ejson.Int(1), client)
	if err != nil {
		t.Fatal(err)
	}
	if number, _ := result.Integer(); number != 4 {
		t.Fatalf("result = %d", number)
	}
	if observed.ID == "" || observed.ClientContext.Kind() != ejson.KindObject {
		t.Fatalf("execution = %#v", observed)
	}
}

func TestCacheKeyPreservesObjectOrder(t *testing.T) {
	server := NewServer()
	calls := 0
	err := server.AddMethod("cached", func(_ context.Context, _ *Client, _ ejson.Value) (ejson.Value, error) {
		calls++
		return ejson.Int(int64(calls)), nil
	}, MethodOptions{Cache: true, MaxAge: time.Minute})
	if err != nil {
		t.Fatal(err)
	}
	first := ejson.Object(ejson.Field{Key: "a", Value: ejson.Int(1)}, ejson.Field{Key: "b", Value: ejson.Int(2)})
	second := ejson.Object(ejson.Field{Key: "b", Value: ejson.Int(2)}, ejson.Field{Key: "a", Value: ejson.Int(1)})
	for _, params := range []ejson.Value{first, first, second} {
		if _, err := server.Call(context.Background(), "cached", params, nil); err != nil {
			t.Fatal(err)
		}
	}
	if calls != 2 {
		t.Fatalf("handler calls = %d", calls)
	}
}

func TestValidatedAndMiddlewareParamsReachHandlerAndCache(t *testing.T) {
	server := NewServer()
	calls := 0
	err := server.AddMethod("normalized", func(_ context.Context, _ *Client, value ejson.Value) (ejson.Value, error) {
		calls++
		return value, nil
	}, MethodOptions{
		Cache: true,
		Validate: func(_ ejson.Value) (ejson.Value, []ValidationIssue) {
			return ejson.Int(3), nil
		},
		Middleware: []Middleware{func(_ context.Context, _ *Client, value ejson.Value) (ejson.Value, error) {
			number, _ := value.Integer()
			return ejson.Int(number + 1), nil
		}},
	})
	if err != nil {
		t.Fatal(err)
	}
	for _, input := range []ejson.Value{ejson.String("first"), ejson.String("second")} {
		result, err := server.Call(context.Background(), "normalized", input, nil)
		if err != nil {
			t.Fatal(err)
		}
		if number, _ := result.Integer(); number != 4 {
			t.Fatalf("result = %d", number)
		}
	}
	if calls != 1 {
		t.Fatalf("handler calls = %d, want 1", calls)
	}
}

func TestProtectedMethodFailsClosed(t *testing.T) {
	server := NewServer()
	err := server.AddMethod("secret", func(context.Context, *Client, ejson.Value) (ejson.Value, error) {
		return ejson.Bool(true), nil
	}, MethodOptions{Protected: true})
	if err != nil {
		t.Fatal(err)
	}
	_, err = server.Call(context.Background(), "secret", ejson.Null(), nil)
	if err == nil || err.Error() != "Method Forbidden" {
		t.Fatalf("error = %v", err)
	}
}

func TestDefaultLogoutAndConditionalLogin(t *testing.T) {
	server := NewServer()
	client := NewClient("signed-in")
	if server.HasMethod(protocol.MethodLogin) || server.HasMethod(protocol.MethodList) {
		t.Fatal("optional or reserved method was installed by default")
	}
	if _, err := server.Call(context.Background(), protocol.MethodLogout, ejson.Null(), client); err == nil || err.Error() != protocol.ErrorMethodForbidden {
		t.Fatalf("anonymous logout = %v", err)
	}
	client.SetContext(ejson.Object(ejson.Field{Key: "user", Value: ejson.Object(ejson.Field{Key: "_id", Value: ejson.String("u1")})}))
	client.SetAuthenticated(true)
	result, err := server.Call(context.Background(), protocol.MethodLogout, ejson.Null(), client)
	if value, ok := result.Boolean(); err != nil || !ok || !value || client.Authenticated() || client.UserID() != "" || client.Context().Kind() != ejson.KindNull {
		t.Fatalf("logout = %#v, %v; client=%#v", result, err, client)
	}
	if err := server.SetAuth(func(context.Context, *Client, ejson.Value) (ejson.Value, error) {
		return ejson.Null(), nil
	}, func(context.Context, *Client, ejson.Value) (ejson.Value, error) {
		return ejson.String("application login"), nil
	}); err != nil {
		t.Fatal(err)
	}
	result, err = server.Call(context.Background(), protocol.MethodLogin, ejson.Null(), client)
	if value, ok := result.Text(); err != nil || !ok || value != "application login" {
		t.Fatalf("conditional login = %#v, %v", result, err)
	}
}

func TestSensitiveMethodRedactsTelemetryIncludingCacheHits(t *testing.T) {
	server := NewServer()
	var events []MethodExecution
	server.OnMethodExecution(func(event MethodExecution) { events = append(events, event) })
	if err := server.AddMethod("secret", func(_ context.Context, _ *Client, _ ejson.Value) (ejson.Value, error) {
		return ejson.String("private result"), nil
	}, MethodOptions{Sensitive: true, Cache: true}); err != nil {
		t.Fatal(err)
	}
	for range 2 {
		if _, err := server.Call(context.Background(), "secret", ejson.String("private input"), nil); err != nil {
			t.Fatal(err)
		}
	}
	if len(events) != 2 {
		t.Fatalf("timing events = %d", len(events))
	}
	for _, event := range events {
		params, _ := event.Params.Text()
		result, _ := event.Result.Text()
		if params != RedactedMethodTelemetry || result != RedactedMethodTelemetry {
			t.Fatalf("sensitive event = %#v", event)
		}
	}
}

func TestAuthenticationPanicReturnsAnInternalFailure(t *testing.T) {
	server := NewServer()
	if err := server.SetAuth(func(context.Context, *Client, ejson.Value) (ejson.Value, error) {
		panic("private authentication detail")
	}, func(context.Context, *Client, ejson.Value) (ejson.Value, error) {
		return ejson.Bool(true), nil
	}); err != nil {
		t.Fatal(err)
	}
	client := NewClient("")
	var public PublicError

	if err := server.Authenticate(context.Background(), client, ejson.Object()); err == nil {
		t.Fatal("authentication panic did not return a failure")
	} else if errors.As(err, &public) {
		t.Fatalf("authentication panic became public: %v", err)
	}
	if client.Authenticated() || client.Context().Kind() != ejson.KindNull {
		t.Fatal("authentication panic retained authority")
	}
}

func TestCacheMissEvictionIsOrder1(t *testing.T) {
	server := NewServer()
	var calls atomic.Int64
	if err := server.AddMethod("cached", func(_ context.Context, _ *Client, params ejson.Value) (ejson.Value, error) {
		n := calls.Add(1)
		_ = params
		return ejson.Int(n), nil
	}, MethodOptions{Cache: true, MaxAge: time.Minute}); err != nil {
		t.Fatal(err)
	}

	ctx := context.Background()
	start := time.Now()
	for i := range 2000 {
		if _, err := server.Call(ctx, "cached", ejson.Int(int64(i)), nil); err != nil {
			t.Fatalf("call %d failed: %v", i, err)
		}
	}
	if elapsed := time.Since(start); elapsed > 100*time.Millisecond {
		t.Fatalf("2,000 cache misses took %s, expected O(1) (<100ms)", elapsed)
	}
	if got := calls.Load(); got != 2000 {
		t.Fatalf("expected 2000 misses, got %d", got)
	}

	// Key 1999 must still be cached, while key 0 must have been evicted (cap 1000).
	if _, err := server.Call(ctx, "cached", ejson.Int(1999), nil); err != nil {
		t.Fatal(err)
	}
	if got := calls.Load(); got != 2000 {
		t.Fatalf("expected key 1999 cache hit, got calls=%d", got)
	}
	if _, err := server.Call(ctx, "cached", ejson.Int(0), nil); err != nil {
		t.Fatal(err)
	}
	if got := calls.Load(); got != 2001 {
		t.Fatalf("expected evicted key 0 to miss, got calls=%d", got)
	}

	// Expired head entries are evicted before newer live entries.
	shortServer := NewServer()
	var shortCalls atomic.Int64
	if err := shortServer.AddMethod("short", func(_ context.Context, _ *Client, _ ejson.Value) (ejson.Value, error) {
		return ejson.Int(shortCalls.Add(1)), nil
	}, MethodOptions{Cache: true, MaxAge: 15 * time.Millisecond}); err != nil {
		t.Fatal(err)
	}
	for i := range 50 {
		if _, err := shortServer.Call(ctx, "short", ejson.Int(int64(i)), nil); err != nil {
			t.Fatal(err)
		}
	}
	time.Sleep(25 * time.Millisecond)
	for i := 50; i < 1050; i++ {
		if _, err := shortServer.Call(ctx, "short", ejson.Int(int64(i)), nil); err != nil {
			t.Fatal(err)
		}
	}
	if _, err := shortServer.Call(ctx, "short", ejson.Int(1049), nil); err != nil {
		t.Fatal(err)
	}
	if got := shortCalls.Load(); got != 1050 {
		t.Fatalf("expected key 1049 to remain cached after expired heads evicted, got calls=%d", got)
	}
}

func TestNewIDFormatAndUniqueness(t *testing.T) {
	uuidPattern := regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	const perWorker = 500
	const workers = 4

	results := make([][]string, workers)
	var wg sync.WaitGroup
	for w := range workers {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			list := make([]string, perWorker)
			for i := range perWorker {
				list[i] = newID()
			}
			results[idx] = list
		}(w)
	}
	wg.Wait()

	seen := make(map[string]struct{}, perWorker*workers)
	for w, list := range results {
		for i, id := range list {
			if !uuidPattern.MatchString(id) {
				t.Fatalf("worker %d item %d invalid UUID v4 %q", w, i, id)
			}
			if _, dup := seen[id]; dup {
				t.Fatalf("duplicate UUID generated: %s", fmt.Sprintf("%s", id))
			}
			seen[id] = struct{}{}
		}
	}
}
