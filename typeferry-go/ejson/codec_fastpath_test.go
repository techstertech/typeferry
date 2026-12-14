package ejson

import (
	"bytes"
	"encoding/json"
	"math"
	"reflect"
	"strings"
	"testing"
)

func TestValueConstructorsAndAccessorsIsolateCallerSlices(t *testing.T) {
	raw := []byte{1, 2, 3}
	binVal := Binary(raw)
	raw[0] = 99

	items := []Value{String("a"), binVal}
	arrVal := Array(items...)
	items[0] = String("mutated")

	fields := []Field{{Key: "first", Value: arrVal}}
	objVal := Object(fields...)
	fields[0] = Field{Key: "mutated", Value: Null()}

	gotFields := objVal.Fields()
	if len(gotFields) != 1 || gotFields[0].Key != "first" {
		t.Fatalf("object fields polluted by caller slice mutation: %+v", gotFields)
	}
	gotFields[0].Key = "changed"

	gotItems := objVal.Fields()[0].Value.Items()
	if len(gotItems) != 2 {
		t.Fatalf("unexpected items length: %d", len(gotItems))
	}
	if text, ok := gotItems[0].Text(); !ok || text != "a" {
		t.Fatalf("array item mutated: %q", text)
	}
	gotItems[0] = Null()

	lookedUp, ok := objVal.Lookup("first")
	if !ok || lookedUp.Items()[0].Kind() != KindString {
		t.Fatal("accessor slice mutation leaked back into Value")
	}

	codec := NewCodec()
	encoded, err := codec.Stringify(objVal, false)
	if err != nil {
		t.Fatal(err)
	}
	if encoded != `{"first":["a",{"$binary":"AQID"}]}` {
		t.Fatalf("binary or container mutated: %s", encoded)
	}
}

func TestStringifyMatchesEncodingJSONStringsAndFloats(t *testing.T) {
	codec := NewCodec()

	stringSamples := []string{
		"",
		"hello world",
		`quotes "and" \backslashes\`,
		"controls:\x00\x01\x08\x09\x0a\x0c\x0d\x1b\x1f",
		"html:<script>&\"'</script>",
		"separators:\u2028\u2029",
		"unicode:café 日本語 😀🚀",
		"invalid:\xff\xfe",
	}
	for _, sample := range stringSamples {
		var wantBuf bytes.Buffer
		enc := json.NewEncoder(&wantBuf)
		enc.SetEscapeHTML(false)
		if err := enc.Encode(sample); err != nil {
			t.Fatalf("json.Encoder failed on %q: %v", sample, err)
		}
		want := strings.TrimSuffix(wantBuf.String(), "\n")

		got, err := codec.Stringify(String(sample), false)
		if err != nil {
			t.Fatalf("Stringify failed on %q: %v", sample, err)
		}
		if got != want {
			t.Fatalf("Stringify(%q) = %q, want %q", sample, got, want)
		}
	}

	floatSamples := []float64{
		0,
		math.Copysign(0, -1),
		1,
		-1,
		1.5,
		-0.000125,
		1e-6,
		1e-7,
		1.234567890123456e-20,
		1e20,
		1e21,
		3.141592653589793,
		math.MaxFloat64,
		math.SmallestNonzeroFloat64,
	}
	for _, sample := range floatSamples {
		wantBytes, err := json.Marshal(sample)
		if err != nil {
			t.Fatalf("json.Marshal(%v) failed: %v", sample, err)
		}
		got, err := codec.Stringify(Float(sample), false)
		if err != nil {
			t.Fatalf("Stringify(%v) failed: %v", sample, err)
		}
		if got != string(wantBytes) {
			t.Fatalf("Stringify(%v) = %q, want %q", sample, got, string(wantBytes))
		}
	}
}

func TestStringifyCanonicalUTF16AndArrayIndexOrdering(t *testing.T) {
	codec := NewCodec()
	value := Object(
		Field{Key: "z", Value: Int(1)},
		Field{Key: "10", Value: Int(2)},
		Field{Key: "01", Value: Int(3)},
		Field{Key: "4294967295", Value: Int(4)},
		Field{Key: "4294967294", Value: Int(5)},
		Field{Key: "0", Value: Int(6)},
		Field{Key: "\U00010000", Value: Int(7)},
		Field{Key: "\uE000", Value: Int(8)},
		Field{Key: "2", Value: Int(9)},
		Field{Key: "a", Value: Int(10)},
	)

	nonCanonical, err := codec.Stringify(value, false)
	if err != nil {
		t.Fatal(err)
	}
	wantNonCanonical := `{"0":6,"2":9,"10":2,"4294967294":5,"z":1,"01":3,"4294967295":4,"𐀀":7,"":8,"a":10}`
	if nonCanonical != wantNonCanonical {
		t.Fatalf("non-canonical = %s, want %s", nonCanonical, wantNonCanonical)
	}

	canonical, err := codec.Stringify(value, true)
	if err != nil {
		t.Fatal(err)
	}
	// In UTF-16, U+10000 encodes as surrogate pair D800 DC00 (< E000), whereas UTF-8 byte order puts U+E000 before U+10000.
	wantCanonical := `{"0":6,"2":9,"10":2,"4294967294":5,"01":3,"4294967295":4,"a":10,"z":1,"𐀀":7,"":8}`
	if canonical != wantCanonical {
		t.Fatalf("canonical = %s, want %s", canonical, wantCanonical)
	}
}

func TestSinglePassParseEdgeCases(t *testing.T) {
	codec := NewCodec()

	// Outer object has $escape plus extra key: NOT an $escape wrapper, so inner $date decodes to Date.
	multiKey, err := codec.Parse(`{"$escape":{"$date":1700000000000},"extra":1}`)
	if err != nil {
		t.Fatalf("multiKey parse failed: %v", err)
	}
	inner, ok := multiKey.Lookup("$escape")
	if !ok || inner.Kind() != KindDate {
		t.Fatalf("expected inner $escape value to decode to KindDate, got kind=%v", inner.Kind())
	}

	// Single-key $escape still leaves direct children untagged while decoding deeper descendants.
	escaped, err := codec.Parse(`{"$escape":{"$date":0,"nested":{"$date":123}}}`)
	if err != nil {
		t.Fatalf("escaped parse failed: %v", err)
	}
	if dateRaw, ok := escaped.Lookup("$date"); !ok || dateRaw.Kind() != KindInt {
		t.Fatalf("expected raw int inside single $escape, got kind=%v", dateRaw.Kind())
	}
	if nested, ok := escaped.Lookup("nested"); !ok || nested.Kind() != KindDate {
		t.Fatalf("expected deeper descendant inside $escape to decode to Date, got kind=%v", nested.Kind())
	}

	// Duplicate key semantics across small (linear) and larger (map) objects.
	smallDup, err := codec.Parse(`{"b":1,"a":2,"b":9,"c":3}`)
	if err != nil {
		t.Fatalf("smallDup failed: %v", err)
	}
	wantSmall := []string{"b", "a", "c"}
	gotSmallKeys := make([]string, len(smallDup.Fields()))
	for i, f := range smallDup.Fields() {
		gotSmallKeys[i] = f.Key
	}
	if !reflect.DeepEqual(gotSmallKeys, wantSmall) {
		t.Fatalf("small duplicate keys = %v, want %v", gotSmallKeys, wantSmall)
	}
	if val, ok := smallDup.Lookup("b"); !ok || val.int != 9 {
		t.Fatalf("small duplicate value = %+v, want 9", val)
	}

	largeDup, err := codec.Parse(`{"k0":0,"k1":1,"k2":2,"k3":3,"k4":4,"k5":5,"k6":6,"k7":7,"k8":8,"k9":9,"k2":22}`)
	if err != nil {
		t.Fatalf("largeDup failed: %v", err)
	}
	if val, ok := largeDup.Lookup("k2"); !ok || val.int != 22 || len(largeDup.Fields()) != 10 {
		t.Fatalf("large duplicate mismatch: val=%+v len=%d", val, len(largeDup.Fields()))
	}

	// Surrogate pairs and invalid UTF escapes match encoding/json semantics.
	surrogate, err := codec.Parse(`"\uD83D\uDE00\uD800x\\\/\b\f\n\r\t\""`)
	if err != nil {
		t.Fatalf("surrogate parse failed: %v", err)
	}
	wantText := "\U0001F600\ufffdx\\/\b\f\n\r\t\""
	if text, ok := surrogate.Text(); !ok || text != wantText {
		t.Fatalf("surrogate text = %q, want %q", text, wantText)
	}

	// Strict JSON rejections.
	invalidInputs := []string{
		"",
		"   ",
		"01",
		"-01",
		"1.",
		".1",
		"1e",
		"1e+",
		"[1,]",
		`{"a":1,}`,
		`{"a" 1}`,
		`"unterminated`,
		"\"bad\ncontrol\"",
		`"\u123"`,
		`"\uZZZZ"`,
		`"\x20"`,
		"{} []",
		`{"$escape":123}`,
	}
	for _, bad := range invalidInputs {
		if _, err := codec.Parse(bad); err == nil {
			t.Fatalf("expected strict JSON parse rejection for %q", bad)
		}
	}
}
