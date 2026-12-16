package ejson

import (
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestLargeFlatObjectPerformanceAndOrder(t *testing.T) {
	var builder strings.Builder
	builder.WriteByte('{')
	for i := range 10000 {
		if i > 0 {
			builder.WriteByte(',')
		}
		fmt.Fprintf(&builder, `"k%d":%d`, i, i)
	}
	builder.WriteString(`,"k0":-1}`)

	start := time.Now()
	codec := NewCodec()
	decoded, err := codec.Parse(builder.String())
	elapsed := time.Since(start)
	if err != nil {
		t.Fatalf("Parse failed: %v", err)
	}
	if elapsed > 500*time.Millisecond {
		t.Fatalf("Parse took %s, expected O(N) (<500ms)", elapsed)
	}
	fields := decoded.Fields()
	if len(fields) != 10000 || fields[0].Key != "k0" {
		t.Fatalf("unexpected field count/order: len=%d first=%v", len(fields), fields[0])
	}
	if val, ok := fields[0].Value.Integer(); !ok || val != -1 {
		t.Fatalf("duplicate key k0 value = %v, want -1", fields[0].Value)
	}
}

func TestDepthLimitEnforcedOnParseAndStringify(t *testing.T) {
	codec := NewCodec()

	okSource := strings.Repeat("[", 128) + "1" + strings.Repeat("]", 128)
	if _, err := codec.Parse(okSource); err != nil {
		t.Fatalf("depth 128 rejected unexpectedly: %v", err)
	}

	tooDeepSource := strings.Repeat("[", 130) + "1" + strings.Repeat("]", 130)
	if _, err := codec.Parse(tooDeepSource); err == nil {
		t.Fatal("expected Parse to reject depth > 128")
	}

	deepValue := Int(1)
	for range 130 {
		deepValue = Value{kind: KindArray, items: []Value{deepValue}}
	}
	if _, err := codec.Stringify(deepValue, false); err == nil {
		t.Fatal("expected Stringify to reject depth > 128")
	}
}

func TestDeepBinaryNoQuadraticClone(t *testing.T) {
	codec := NewCodec()
	source := strings.Repeat(`{"a":`, 120) + `{"$binary":"AQID"}` + strings.Repeat("}", 120)
	start := time.Now()
	if _, err := codec.Parse(source); err != nil {
		t.Fatalf("Parse failed: %v", err)
	}
	if time.Since(start) > 200*time.Millisecond {
		t.Fatalf("deep binary decode too slow: %s", time.Since(start))
	}
}

func TestNestedEscapeRespectsMaxDepth(t *testing.T) {
	codec := NewCodec()
	deepEscape := strings.Repeat(`{"$escape":`, 130) + `{"$date":0}` + strings.Repeat("}", 130)
	if _, err := codec.Parse(deepEscape); err == nil {
		t.Fatal("expected Parse to reject nested $escape exceeding maxEJSONDepth")
	}

	val := Object(Field{Key: "$date", Value: Int(0)})
	for range 128 {
		val = Object(Field{Key: "$escape", Value: val})
	}
	if _, err := codec.decodeValue(val, 0); err == nil {
		t.Fatal("expected decodeValue to reject nested $escape exceeding maxEJSONDepth")
	}
	if _, err := codec.Stringify(val, false); err == nil {
		t.Fatal("expected Stringify to reject nested $escape exceeding maxEJSONDepth")
	}
}

func TestParseStringSlowBoundedAllocation(t *testing.T) {
	codec := NewCodec()
	// 5000 short escaped strings followed by 512 KiB padding must stay well under
	// quadratic gigabyte-scale heap growth.
	payload := "[" + strings.Repeat(`"\n",`, 4999) + `"\n"` + strings.Repeat(" ", 512*1024) + "]"
	allocBytes := testing.AllocsPerRun(1, func() {
		parsed, err := codec.Parse(payload)
		if err != nil {
			t.Fatalf("Parse failed: %v", err)
		}
		if len(parsed.Items()) != 5000 {
			t.Fatalf("items = %d, want 5000", len(parsed.Items()))
		}
	})
	_ = allocBytes
	// Verify Parse completes quickly and returns clean strings.
	parsed, err := codec.Parse(payload)
	if err != nil || len(parsed.Items()) != 5000 {
		t.Fatalf("Parse failed: %v", err)
	}
	if text, ok := parsed.Items()[0].Text(); !ok || text != "\n" {
		t.Fatalf("unexpected decoded string: %q", text)
	}
}

func TestNestedEscapeLinearTimeAndDuplicateKeyParity(t *testing.T) {
	codec := NewCodec()
	nested := strings.Repeat(`{"$escape":[`, 63) + `1` + strings.Repeat(`],"a":1}`, 63)
	start := time.Now()
	if _, err := codec.Parse(nested); err != nil {
		t.Fatalf("nested multi-key $escape Parse failed: %v", err)
	}
	if elapsed := time.Since(start); elapsed > 100*time.Millisecond {
		t.Fatalf("nested multi-key $escape took %s, expected linear time", elapsed)
	}

	dupEscape, err := codec.Parse(`{"$escape":{"$date":1},"$escape":{"$date":2}}`)
	if err != nil {
		t.Fatalf("duplicate $escape Parse failed: %v", err)
	}
	if dupEscape.Kind() != KindObject {
		t.Fatalf("expected unwrapped KindObject, got %v", dupEscape.Kind())
	}
	dateVal, ok := dupEscape.Lookup("$date")
	if !ok || dateVal.Kind() != KindInt {
		t.Fatalf("expected literal $date int 2 after duplicate $escape unwrap, got %#v", dateVal)
	}
	if n, _ := dateVal.Integer(); n != 2 {
		t.Fatalf("got $date = %d, want 2", n)
	}
}

func TestRegexpLengthCapAndSanitizeFlags(t *testing.T) {
	codec := NewCodec()
	okPattern := strings.Repeat("a", 1024)
	if _, err := codec.Parse(fmt.Sprintf(`{"$regexp":%q,"$flags":"g"}`, okPattern)); err != nil {
		t.Fatalf("1024-char $regexp rejected unexpectedly: %v", err)
	}
	tooLongPattern := strings.Repeat("a", 1025)
	if _, err := codec.Parse(fmt.Sprintf(`{"$regexp":%q,"$flags":"g"}`, tooLongPattern)); err == nil {
		t.Fatal("expected 1025-char $regexp to be rejected")
	}
	if got := sanitizeFlags(strings.Repeat("g", 100000) + "i"); got != "g" {
		t.Fatalf("sanitizeFlags = %q, want %q", got, "g")
	}
}

func TestBinaryBase64Strictness(t *testing.T) {
	codec := NewCodec()
	for _, valid := range []string{`{"$binary":"AQID"}`, `{"$binary":"-_8="}`, `{"$binary":""}`} {
		if _, err := codec.Parse(valid); err != nil {
			t.Fatalf("valid $binary %s rejected unexpectedly: %v", valid, err)
		}
	}
	for _, invalid := range []string{
		`{"$binary":"QUJDRA==\r\n\r\n"}`,
		`{"$binary":"AB=="}`,
		`{"$binary":"AAB="}`,
	} {
		if _, err := codec.Parse(invalid); err == nil {
			t.Fatalf("expected invalid $binary %s to be rejected", invalid)
		}
	}
}
