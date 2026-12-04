package redistransport

import (
	"context"
	"os"
	"strings"
	"testing"
	"time"

	"github.com/leonardoventurini/typeferry/typeferry-go/ejson"
	"github.com/leonardoventurini/typeferry/typeferry-go/runtime"
)

type channelSocket struct{ frames chan string }

func (socket *channelSocket) SendText(_ context.Context, frame string) error {
	socket.frames <- frame
	return nil
}

func (socket *channelSocket) Close() error { return nil }

func waitForPresenceStats(
	t *testing.T,
	ctx context.Context,
	client *Client,
	match func(Stats) bool,
	description string,
) {
	t.Helper()

	ticker := time.NewTicker(10 * time.Millisecond)
	defer ticker.Stop()

	var lastStats Stats
	var lastErr error

	for {
		lastStats, lastErr = client.Stats(ctx)
		if lastErr == nil && match(lastStats) {
			return
		}

		select {
		case <-ctx.Done():
			t.Fatalf("%s = %#v, %v", description, lastStats, lastErr)
		case <-ticker.C:
		}
	}
}

func TestRedisCrossInstanceDelivery(t *testing.T) {
	url := os.Getenv("TYPEFERRY_TEST_REDIS_URL")
	if url == "" {
		t.Skip("set TYPEFERRY_TEST_REDIS_URL to a disposable Redis instance")
	}
	options, err := ParseURL(url)
	if err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	first := runtime.NewServer()
	second := runtime.NewServer()
	for _, server := range []*runtime.Server{first, second} {
		if err := server.AddEvent("changed", runtime.EventOptions{Cluster: true}); err != nil {
			t.Fatal(err)
		}
	}
	firstRedis, err := Connect(ctx, first, options)
	if err != nil {
		t.Fatal(err)
	}
	defer firstRedis.Close()
	secondURL := url
	if strings.HasPrefix(url, "redis://") {
		secondURL = "valkey://" + strings.TrimPrefix(url, "redis://")
	}
	secondRedis, err := ConnectURL(ctx, second, secondURL)
	if err != nil {
		t.Fatal(err)
	}
	defer secondRedis.Close()
	socket := &channelSocket{frames: make(chan string, 2)}
	client := runtime.NewClient("peer")
	client.SetSocket(socket)
	second.AddClient(client)
	params := ejson.Object(ejson.Field{Key: "events", Value: ejson.Array(ejson.String("changed"))}, ejson.Field{Key: "channel", Value: ejson.String("room")})
	if _, err := second.Call(ctx, "rpc:on", params, client); err != nil {
		t.Fatal(err)
	}
	if err := first.EmitEvent(ctx, "changed", "room", ejson.Object(ejson.Field{Key: "n", Value: ejson.Int(1)})); err != nil {
		t.Fatal(err)
	}
	select {
	case frame := <-socket.frames:
		if frame == "" {
			t.Fatal("empty frame")
		}
	case <-ctx.Done():
		t.Fatal("cluster event did not arrive")
	}
	waitForPresenceStats(
		t,
		ctx,
		secondRedis,
		func(stats Stats) bool { return stats.ClientCount == 1 },
		"presence stats",
	)
	client.SetContext(ejson.Object(ejson.Field{Key: "user", Value: ejson.Object(ejson.Field{Key: "_id", Value: ejson.String("user")})}))
	second.RefreshClientPresence(client)
	// RefreshClientPresence notifies the background presenceLoop asynchronously.
	waitForPresenceStats(
		t,
		ctx,
		firstRedis,
		func(stats Stats) bool {
			return stats.UserCount == 1 && len(stats.Users) == 1 && stats.Users[0] == "user"
		},
		"authenticated presence",
	)
	// Runtime retirement must remove shared presence even when transports
	// have not delivered their final per-client disconnect callback yet.
	if err := second.Close(); err != nil {
		t.Fatal(err)
	}
	stats, err := secondRedis.Stats(ctx)
	if err != nil || stats.ClientCount != 0 || stats.UserCount != 0 {
		t.Fatalf("presence after disconnect = %#v, %v", stats, err)
	}
}
