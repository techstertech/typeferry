package websocket

import (
	"context"
	"encoding/json"
	"sync"
	"testing"
	"time"
)

type fixtureSocket struct {
	mu      sync.Mutex
	sent    []string
	closed  bool
	changed chan struct{}
}

func (socket *fixtureSocket) SendText(_ context.Context, message string) error {
	socket.mu.Lock()
	defer socket.mu.Unlock()
	socket.sent = append(socket.sent, message)
	if socket.changed != nil {
		select {
		case socket.changed <- struct{}{}:
		default:
		}
	}
	return nil
}

func (socket *fixtureSocket) Close() error {
	socket.mu.Lock()
	defer socket.mu.Unlock()
	socket.closed = true
	return nil
}

func (socket *fixtureSocket) next(t *testing.T) map[string]any {
	t.Helper()
	socket.mu.Lock()
	defer socket.mu.Unlock()
	if len(socket.sent) == 0 {
		t.Fatal("expected a server frame")
	}
	var result map[string]any
	if err := json.Unmarshal([]byte(socket.sent[0]), &result); err != nil {
		t.Fatal(err)
	}
	socket.sent = socket.sent[1:]
	return result
}

func (socket *fixtureSocket) empty() bool {
	socket.mu.Lock()
	defer socket.mu.Unlock()
	return len(socket.sent) == 0
}

// A negative unit test observes the entire interval, including frames emitted
// after dispatch returns. Notifications are registered under the buffer lock.
func (socket *fixtureSocket) quietWithin(within time.Duration) bool {
	socket.mu.Lock()
	if len(socket.sent) != 0 {
		socket.mu.Unlock()
		return false
	}
	changed := make(chan struct{}, 1)
	socket.changed = changed
	socket.mu.Unlock()

	timer := time.NewTimer(within)
	defer timer.Stop()
	select {
	case <-changed:
		return false
	case <-timer.C:
		return socket.empty()
	}
}
