package ejson

import (
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"math"
	"slices"
	"sort"
	"strconv"
	"strings"
	"sync"
	"unicode/utf16"
	"unicode/utf8"
)

const (
	validRegexFlags        = "gimuy"
	maxEJSONDepth          = 128
	maxRegexpPatternLength = 1024
	maxDetachedInputLen    = 4096
	hexDigits              = "0123456789abcdef"
)

type TypeFactory func(Value) (Value, error)

// Codec scopes custom-type registrations to one application rather than a
// process global. Registration and decoding are safe for concurrent calls.
type Codec struct {
	mu        sync.RWMutex
	factories map[string]TypeFactory
}

func NewCodec() *Codec {
	return &Codec{factories: make(map[string]TypeFactory)}
}

func (codec *Codec) RegisterType(name string, factory TypeFactory) error {
	if name == "" || factory == nil {
		return errors.New("custom EJSON type requires a name and factory")
	}

	codec.mu.Lock()
	defer codec.mu.Unlock()
	if _, exists := codec.factories[name]; exists {
		return fmt.Errorf("custom EJSON type %s is already registered", name)
	}
	codec.factories[name] = factory
	return nil
}

// Parse decodes one complete EJSON document in a single linear pass,
// preserving object key order without re-parsing subtrees.
func (codec *Codec) Parse(source string) (Value, error) {
	parser := jsonParser{codec: codec, src: source}
	value, hasTag, err := parser.parseValue(0)
	if err != nil {
		return Value{}, err
	}
	parser.skipWhitespace()
	if parser.pos != len(parser.src) {
		return Value{}, errors.New("EJSON contains trailing data")
	}
	if !hasTag {
		return value, nil
	}
	return codec.decodeValue(value, 0)
}

type jsonParser struct {
	codec *Codec
	src   string
	pos   int
}

func (p *jsonParser) skipWhitespace() {
	for p.pos < len(p.src) {
		switch p.src[p.pos] {
		case ' ', '\t', '\n', '\r':
			p.pos++
		default:
			return
		}
	}
}

func (p *jsonParser) detachSlice(start, end int) string {
	text := p.src[start:end]
	if len(p.src) > maxDetachedInputLen && len(text) < len(p.src)/2 {
		return strings.Clone(text)
	}
	return text
}

func (p *jsonParser) parseValue(depth int) (Value, bool, error) {
	p.skipWhitespace()
	if p.pos >= len(p.src) {
		return Value{}, false, errors.New("unexpected end of EJSON input")
	}
	switch p.src[p.pos] {
	case 'n':
		if p.pos+4 <= len(p.src) && p.src[p.pos:p.pos+4] == "null" {
			p.pos += 4
			return Null(), false, nil
		}
		return Value{}, false, errors.New("invalid literal in EJSON")
	case 't':
		if p.pos+4 <= len(p.src) && p.src[p.pos:p.pos+4] == "true" {
			p.pos += 4
			return Bool(true), false, nil
		}
		return Value{}, false, errors.New("invalid literal in EJSON")
	case 'f':
		if p.pos+5 <= len(p.src) && p.src[p.pos:p.pos+5] == "false" {
			p.pos += 5
			return Bool(false), false, nil
		}
		return Value{}, false, errors.New("invalid literal in EJSON")
	case '"':
		text, err := p.parseString()
		if err != nil {
			return Value{}, false, err
		}
		return String(text), false, nil
	case '[':
		return p.parseArray(depth)
	case '{':
		return p.parseObject(depth)
	case '-', '0', '1', '2', '3', '4', '5', '6', '7', '8', '9':
		val, err := p.parseNumber()
		return val, false, err
	default:
		return Value{}, false, fmt.Errorf("unexpected character %q in EJSON", p.src[p.pos])
	}
}

func (p *jsonParser) parseArray(depth int) (Value, bool, error) {
	if depth >= maxEJSONDepth {
		return Value{}, false, errors.New("EJSON nesting depth exceeds maximum")
	}
	p.pos++ // skip '['
	p.skipWhitespace()
	if p.pos < len(p.src) && p.src[p.pos] == ']' {
		p.pos++
		return Value{kind: KindArray}, false, nil
	}

	items := make([]Value, 0, 4)
	hasTag := false
	for {
		item, itemTag, err := p.parseValue(depth + 1)
		if err != nil {
			return Value{}, false, err
		}
		if itemTag {
			hasTag = true
		}
		items = append(items, item)

		p.skipWhitespace()
		if p.pos >= len(p.src) {
			return Value{}, false, errors.New("unterminated array in EJSON")
		}
		switch p.src[p.pos] {
		case ',':
			p.pos++
		case ']':
			p.pos++
			return Value{kind: KindArray, items: items}, hasTag, nil
		default:
			return Value{}, false, fmt.Errorf("expected ',' or ']' in EJSON array, got %q", p.src[p.pos])
		}
	}
}

func (p *jsonParser) parseObject(depth int) (Value, bool, error) {
	if depth >= maxEJSONDepth {
		return Value{}, false, errors.New("EJSON nesting depth exceeds maximum")
	}
	p.pos++ // skip '{'
	p.skipWhitespace()
	if p.pos < len(p.src) && p.src[p.pos] == '}' {
		p.pos++
		return Value{kind: KindObject}, false, nil
	}

	fields := make([]Field, 0, 4)
	var positions map[string]int
	hasTag := false

	for {
		p.skipWhitespace()
		if p.pos >= len(p.src) || p.src[p.pos] != '"' {
			return Value{}, false, errors.New("EJSON object key must be a string")
		}
		key, err := p.parseString()
		if err != nil {
			return Value{}, false, err
		}
		if len(key) > 0 && key[0] == '$' {
			hasTag = true
		}

		p.skipWhitespace()
		if p.pos >= len(p.src) || p.src[p.pos] != ':' {
			return Value{}, false, errors.New("expected ':' after EJSON object key")
		}
		p.pos++ // skip ':'

		val, valTag, err := p.parseValue(depth + 1)
		if err != nil {
			return Value{}, false, err
		}
		if valTag {
			hasTag = true
		}

		// JSON.parse keeps the first insertion position on duplicate keys.
		duplicateIdx := -1
		if positions != nil {
			if idx, ok := positions[key]; ok {
				duplicateIdx = idx
			}
		} else {
			for i := range fields {
				if fields[i].Key == key {
					duplicateIdx = i
					break
				}
			}
		}

		if duplicateIdx >= 0 {
			fields[duplicateIdx].Value = val
		} else {
			if positions != nil {
				positions[key] = len(fields)
			} else if len(fields) == 8 {
				positions = make(map[string]int, 16)
				for i, existing := range fields {
					positions[existing.Key] = i
				}
				positions[key] = len(fields)
			}
			fields = append(fields, Field{Key: key, Value: val})
		}

		p.skipWhitespace()
		if p.pos >= len(p.src) {
			return Value{}, false, errors.New("unterminated object in EJSON")
		}
		switch p.src[p.pos] {
		case ',':
			p.pos++
		case '}':
			p.pos++
			return Value{kind: KindObject, fields: fields}, hasTag, nil
		default:
			return Value{}, false, fmt.Errorf("expected ',' or '}' in EJSON object, got %q", p.src[p.pos])
		}
	}
}

func (p *jsonParser) parseString() (string, error) {
	p.pos++ // skip opening '"'
	start := p.pos
	for p.pos < len(p.src) {
		b := p.src[p.pos]
		if b == '"' {
			text := p.detachSlice(start, p.pos)
			p.pos++
			return text, nil
		}
		if b == '\\' || b >= utf8.RuneSelf {
			return p.parseStringSlow(start)
		}
		if b < 0x20 {
			return "", errors.New("unescaped control character in EJSON string")
		}
		p.pos++
	}
	return "", errors.New("unterminated EJSON string")
}

func (p *jsonParser) parseStringSlow(start int) (string, error) {
	var builder strings.Builder
	// Grow only for the already-scanned prefix, never the entire remaining document.
	initial := (p.pos - start) + 16
	if initial < 32 {
		initial = 32
	} else if initial > 256 {
		initial = 256
	}
	builder.Grow(initial)
	builder.WriteString(p.src[start:p.pos])

	for p.pos < len(p.src) {
		b := p.src[p.pos]
		if b == '"' {
			p.pos++
			return builder.String(), nil
		}
		if b < 0x20 {
			return "", errors.New("unescaped control character in EJSON string")
		}
		if b >= utf8.RuneSelf {
			r, size := utf8.DecodeRuneInString(p.src[p.pos:])
			if r == utf8.RuneError && size == 1 {
				builder.WriteRune(utf8.RuneError)
				p.pos++
			} else {
				builder.WriteString(p.src[p.pos : p.pos+size])
				p.pos += size
			}
			continue
		}
		if b != '\\' {
			chunkStart := p.pos
			p.pos++
			for p.pos < len(p.src) {
				next := p.src[p.pos]
				if next < 0x20 || next == '"' || next == '\\' || next >= utf8.RuneSelf {
					break
				}
				p.pos++
			}
			builder.WriteString(p.src[chunkStart:p.pos])
			continue
		}

		// Handle escape sequence
		p.pos++ // skip '\\'
		if p.pos >= len(p.src) {
			return "", errors.New("unterminated escape sequence in EJSON string")
		}
		switch p.src[p.pos] {
		case '"', '\\', '/':
			builder.WriteByte(p.src[p.pos])
			p.pos++
		case 'b':
			builder.WriteByte('\b')
			p.pos++
		case 'f':
			builder.WriteByte('\f')
			p.pos++
		case 'n':
			builder.WriteByte('\n')
			p.pos++
		case 'r':
			builder.WriteByte('\r')
			p.pos++
		case 't':
			builder.WriteByte('\t')
			p.pos++
		case 'u':
			r1, ok := p.parseHex4()
			if !ok {
				return "", errors.New("invalid \\u escape in EJSON string")
			}
			if utf16.IsSurrogate(r1) {
				if p.pos+6 <= len(p.src) && p.src[p.pos] == '\\' && p.src[p.pos+1] == 'u' {
					saved := p.pos
					p.pos += 1 // parseHex4 expects p.pos at 'u'
					if r2, ok2 := p.parseHex4(); ok2 {
						combined := utf16.DecodeRune(r1, r2)
						if combined != utf8.RuneError {
							builder.WriteRune(combined)
							continue
						}
					}
					p.pos = saved
				}
				builder.WriteRune(utf8.RuneError)
				continue
			}
			builder.WriteRune(r1)
		default:
			return "", fmt.Errorf("invalid escape \\%c in EJSON string", p.src[p.pos])
		}
	}
	return "", errors.New("unterminated EJSON string")
}

// parseHex4 expects p.src[p.pos] == 'u' and advances past the 4 hex digits.
func (p *jsonParser) parseHex4() (rune, bool) {
	if p.pos+5 > len(p.src) {
		return 0, false
	}
	var value rune
	for i := 1; i <= 4; i++ {
		c := p.src[p.pos+i]
		var digit rune
		switch {
		case c >= '0' && c <= '9':
			digit = rune(c - '0')
		case c >= 'a' && c <= 'f':
			digit = rune(c-'a') + 10
		case c >= 'A' && c <= 'F':
			digit = rune(c-'A') + 10
		default:
			return 0, false
		}
		value = (value << 4) | digit
	}
	p.pos += 5
	return value, true
}

func (p *jsonParser) parseNumber() (Value, error) {
	start := p.pos
	if p.src[p.pos] == '-' {
		p.pos++
		if p.pos >= len(p.src) {
			return Value{}, errors.New("invalid EJSON number '-'")
		}
	}
	if p.src[p.pos] == '0' {
		p.pos++
		if p.pos < len(p.src) && p.src[p.pos] >= '0' && p.src[p.pos] <= '9' {
			return Value{}, errors.New("leading zero in EJSON number")
		}
	} else if p.src[p.pos] >= '1' && p.src[p.pos] <= '9' {
		p.pos++
		for p.pos < len(p.src) && p.src[p.pos] >= '0' && p.src[p.pos] <= '9' {
			p.pos++
		}
	} else {
		return Value{}, errors.New("invalid EJSON number")
	}

	isFloat := false
	if p.pos < len(p.src) && p.src[p.pos] == '.' {
		isFloat = true
		p.pos++
		if p.pos >= len(p.src) || p.src[p.pos] < '0' || p.src[p.pos] > '9' {
			return Value{}, errors.New("invalid fraction in EJSON number")
		}
		for p.pos < len(p.src) && p.src[p.pos] >= '0' && p.src[p.pos] <= '9' {
			p.pos++
		}
	}
	if p.pos < len(p.src) && (p.src[p.pos] == 'e' || p.src[p.pos] == 'E') {
		isFloat = true
		p.pos++
		if p.pos < len(p.src) && (p.src[p.pos] == '+' || p.src[p.pos] == '-') {
			p.pos++
		}
		if p.pos >= len(p.src) || p.src[p.pos] < '0' || p.src[p.pos] > '9' {
			return Value{}, errors.New("invalid exponent in EJSON number")
		}
		for p.pos < len(p.src) && p.src[p.pos] >= '0' && p.src[p.pos] <= '9' {
			p.pos++
		}
	}

	raw := p.detachSlice(start, p.pos)
	if !isFloat {
		if integer, err := strconv.ParseInt(raw, 10, 64); err == nil {
			value := Int(integer)
			value.numberText = raw
			return value, nil
		}
	}
	number, err := strconv.ParseFloat(raw, 64)
	if err != nil || math.IsInf(number, 0) {
		return Value{}, fmt.Errorf("invalid EJSON number %s", raw)
	}
	value := Float(number)
	value.numberText = raw
	return value, nil
}

// decodeValue walks an in-memory AST constructed without Parse (retained for security tests).
func (codec *Codec) decodeValue(value Value, depth int) (Value, error) {
	switch value.kind {
	case KindArray:
		if depth >= maxEJSONDepth {
			return Value{}, errors.New("EJSON nesting depth exceeds maximum")
		}
		items := make([]Value, 0, len(value.items))
		for _, item := range value.items {
			decoded, err := codec.decodeValue(item, depth+1)
			if err != nil {
				return Value{}, err
			}
			items = append(items, decoded)
		}
		return Value{kind: KindArray, items: items}, nil
	case KindObject:
		if depth >= maxEJSONDepth {
			return Value{}, errors.New("EJSON nesting depth exceeds maximum")
		}
		if len(value.fields) == 1 && value.fields[0].Key == "$escape" {
			if depth+1 >= maxEJSONDepth {
				return Value{}, errors.New("EJSON nesting depth exceeds maximum")
			}
			inner := value.fields[0].Value
			if inner.kind != KindObject {
				return Value{}, errors.New("$escape value must be an object")
			}
			fields := make([]Field, 0, len(inner.fields))
			for _, field := range inner.fields {
				decoded, err := codec.decodeValue(field.Value, depth+2)
				if err != nil {
					return Value{}, err
				}
				fields = append(fields, Field{Key: field.Key, Value: decoded})
			}
			return Value{kind: KindObject, fields: fields}, nil
		}
		fields := make([]Field, 0, len(value.fields))
		for _, field := range value.fields {
			decoded, err := codec.decodeValue(field.Value, depth+1)
			if err != nil {
				return Value{}, err
			}
			fields = append(fields, Field{Key: field.Key, Value: decoded})
		}
		return codec.decodeObject(fields)
	default:
		return value, nil
	}
}

func (codec *Codec) decodeObject(fields []Field) (Value, error) {
	object := Value{kind: KindObject, fields: fields}
	if !tagShape(fields) {
		return object, nil
	}

	switch len(fields) {
	case 1:
		switch fields[0].Key {
		case "$date":
			millis, ok := fields[0].Value.Integer()
			if !ok {
				return Value{}, errors.New("$date must be integer milliseconds")
			}
			return Date(millis), nil
		case "$InfNaN":
			sign, ok := fields[0].Value.Number()
			if !ok {
				return Value{}, errors.New("$InfNaN must be a number")
			}
			switch sign {
			case 0:
				return Float(math.NaN()), nil
			case 1:
				return Float(math.Inf(1)), nil
			default:
				return Float(math.Inf(-1)), nil
			}
		case "$binary":
			encoded, ok := fields[0].Value.Text()
			if !ok {
				return Value{}, errors.New("$binary must be a string")
			}
			if len(encoded)%4 != 0 {
				return Value{}, errors.New("invalid base64 length")
			}
			if strings.ContainsAny(encoded, "\r\n") {
				return Value{}, errors.New("invalid base64 character")
			}
			if strings.ContainsAny(encoded, "-_") {
				encoded = strings.NewReplacer("-", "+", "_", "/").Replace(encoded)
			}
			data, err := base64.StdEncoding.Strict().DecodeString(encoded)
			if err != nil {
				return Value{}, err
			}
			return Binary(data), nil
		}
	case 2:
		if hasKeys2(fields, "$regexp", "$flags") {
			sourceVal, _ := fieldLookup2(fields, "$regexp")
			flagsVal, _ := fieldLookup2(fields, "$flags")
			source, sourceOK := sourceVal.Text()
			flags, flagsOK := flagsVal.Text()
			if !sourceOK || !flagsOK {
				return Value{}, errors.New("$regexp and $flags must be strings")
			}
			if utf16Len(source) > maxRegexpPatternLength {
				return Value{}, errors.New("$regexp pattern exceeds maximum length")
			}
			return Regex(source, sanitizeFlags(flags)), nil
		}
		if hasKeys2(fields, "$type", "$value") {
			typeVal, _ := fieldLookup2(fields, "$type")
			valueVal, _ := fieldLookup2(fields, "$value")
			name, ok := typeVal.Text()
			if !ok {
				return Value{}, errors.New("$type must be a string")
			}
			codec.mu.RLock()
			factory := codec.factories[name]
			codec.mu.RUnlock()
			if factory == nil {
				return Value{}, fmt.Errorf("Custom EJSON type %s is not defined", name)
			}
			return factory(valueVal)
		}
	}
	return object, nil
}

func hasKeys2(fields []Field, a, b string) bool {
	return (fields[0].Key == a && fields[1].Key == b) || (fields[0].Key == b && fields[1].Key == a)
}

func fieldLookup2(fields []Field, key string) (Value, bool) {
	if fields[0].Key == key {
		return fields[0].Value, true
	}
	if fields[1].Key == key {
		return fields[1].Value, true
	}
	return Value{}, false
}

func tagShape(fields []Field) bool {
	switch len(fields) {
	case 1:
		k := fields[0].Key
		return len(k) > 1 && k[0] == '$' && (k == "$date" || k == "$InfNaN" || k == "$binary" || k == "$escape")
	case 2:
		k0, k1 := fields[0].Key, fields[1].Key
		if len(k0) == 0 || len(k1) == 0 || k0[0] != '$' || k1[0] != '$' {
			return false
		}
		return hasKeys2(fields, "$regexp", "$flags") || hasKeys2(fields, "$type", "$value")
	default:
		return false
	}
}

func utf16Len(s string) int {
	n := 0
	for _, r := range s {
		if r > 0xffff {
			n += 2
		} else {
			n++
		}
	}
	return n
}

func sanitizeFlags(source string) string {
	var runes [50]rune
	count := 0
	for _, r := range source {
		if count >= len(runes) {
			break
		}
		runes[count] = r
		count++
	}
	var result strings.Builder
	for index := 0; index < count; index++ {
		flag := runes[index]
		if !strings.ContainsRune(validRegexFlags, flag) {
			continue
		}
		duplicate := false
		for next := index + 1; next < count; next++ {
			if runes[next] == flag {
				duplicate = true
				break
			}
		}
		if duplicate {
			continue
		}
		result.WriteRune(flag)
	}
	return result.String()
}

// Stringify emits TypeFerry's exact wire text. Canonical mode recursively
// sorts non-index keys by UTF-16 units; ordinary mode retains their insertion
// order. Both modes emit JavaScript array-index keys numerically first.
func (codec *Codec) Stringify(value Value, canonical bool) (string, error) {
	var output bytes.Buffer
	output.Grow(128)
	if err := writeValue(&output, value, canonical, false, 0); err != nil {
		return "", err
	}
	return output.String(), nil
}

func writeValue(output *bytes.Buffer, value Value, canonical, escaped bool, depth int) error {
	switch value.kind {
	case KindNull:
		output.WriteString("null")
	case KindBool:
		if value.bool {
			output.WriteString("true")
		} else {
			output.WriteString("false")
		}
	case KindInt:
		var scratch [24]byte
		output.Write(strconv.AppendInt(scratch[:0], value.int, 10))
	case KindFloat:
		switch {
		case math.IsNaN(value.float):
			if depth >= maxEJSONDepth {
				return errors.New("EJSON nesting depth exceeds maximum")
			}
			output.WriteString(`{"$InfNaN":0}`)
		case math.IsInf(value.float, 1):
			if depth >= maxEJSONDepth {
				return errors.New("EJSON nesting depth exceeds maximum")
			}
			output.WriteString(`{"$InfNaN":1}`)
		case math.IsInf(value.float, -1):
			if depth >= maxEJSONDepth {
				return errors.New("EJSON nesting depth exceeds maximum")
			}
			output.WriteString(`{"$InfNaN":-1}`)
		default:
			writeFloat(output, value.float)
		}
	case KindString:
		writeString(output, value.text)
	case KindArray:
		if depth >= maxEJSONDepth {
			return errors.New("EJSON nesting depth exceeds maximum")
		}
		output.WriteByte('[')
		for index, item := range value.items {
			if index > 0 {
				output.WriteByte(',')
			}
			if err := writeValue(output, item, canonical, false, depth+1); err != nil {
				return err
			}
		}
		output.WriteByte(']')
	case KindObject:
		if depth >= maxEJSONDepth {
			return errors.New("EJSON nesting depth exceeds maximum")
		}
		if tagShape(value.fields) && !escaped {
			output.WriteString(`{"$escape":`)
			if err := writeValue(output, value, canonical, true, depth+1); err != nil {
				return err
			}
			output.WriteByte('}')
			return nil
		}
		fields := orderedFields(value.fields, canonical)
		output.WriteByte('{')
		for index, field := range fields {
			if index > 0 {
				output.WriteByte(',')
			}
			writeString(output, field.Key)
			output.WriteByte(':')
			if err := writeValue(output, field.Value, canonical, false, depth+1); err != nil {
				return err
			}
		}
		output.WriteByte('}')
	case KindDate:
		if depth >= maxEJSONDepth {
			return errors.New("EJSON nesting depth exceeds maximum")
		}
		output.WriteString(`{"$date":`)
		var scratch [24]byte
		output.Write(strconv.AppendInt(scratch[:0], value.int, 10))
		output.WriteByte('}')
	case KindBinary:
		if depth >= maxEJSONDepth {
			return errors.New("EJSON nesting depth exceeds maximum")
		}
		output.WriteString(`{"$binary":"`)
		encLen := base64.StdEncoding.EncodedLen(len(value.bytes))
		var stackBuf [128]byte
		var buf []byte
		if encLen <= len(stackBuf) {
			buf = stackBuf[:encLen]
		} else {
			buf = make([]byte, encLen)
		}
		base64.StdEncoding.Encode(buf, value.bytes)
		output.Write(buf)
		output.WriteString(`"}`)
	case KindRegex:
		if depth >= maxEJSONDepth {
			return errors.New("EJSON nesting depth exceeds maximum")
		}
		if canonical {
			output.WriteString(`{"$flags":`)
			writeString(output, value.flags)
			output.WriteString(`,"$regexp":`)
			writeString(output, value.text)
		} else {
			output.WriteString(`{"$regexp":`)
			writeString(output, value.text)
			output.WriteString(`,"$flags":`)
			writeString(output, value.flags)
		}
		output.WriteByte('}')
	case KindCustom:
		if depth >= maxEJSONDepth {
			return errors.New("EJSON nesting depth exceeds maximum")
		}
		if value.inner == nil {
			return errors.New("custom EJSON value has no inner value")
		}
		output.WriteString(`{"$type":`)
		writeString(output, value.text)
		output.WriteString(`,"$value":`)
		if err := writeValue(output, *value.inner, canonical, false, depth+1); err != nil {
			return err
		}
		output.WriteByte('}')
	default:
		return fmt.Errorf("unsupported EJSON kind %d", value.kind)
	}
	return nil
}

func writeFloat(output *bytes.Buffer, f float64) {
	var scratch [64]byte
	abs := math.Abs(f)
	fmtByte := byte('f')
	if abs != 0 && (abs < 1e-6 || abs >= 1e21) {
		fmtByte = 'e'
	}
	b := strconv.AppendFloat(scratch[:0], f, fmtByte, -1, 64)
	if fmtByte == 'e' {
		// Match Go encoding/json: shorten e-09 -> e-9.
		n := len(b)
		if n >= 4 && b[n-4] == 'e' && b[n-3] == '-' && b[n-2] == '0' {
			b[n-2] = b[n-1]
			b = b[:n-1]
		}
	}
	output.Write(b)
}

func writeString(output *bytes.Buffer, value string) {
	output.WriteByte('"')
	start := 0
	for i := 0; i < len(value); {
		b := value[i]
		if b < utf8.RuneSelf {
			if b >= 0x20 && b != '"' && b != '\\' {
				i++
				continue
			}
			if start < i {
				output.WriteString(value[start:i])
			}
			switch b {
			case '"':
				output.WriteString(`\"`)
			case '\\':
				output.WriteString(`\\`)
			case '\b':
				output.WriteString(`\b`)
			case '\f':
				output.WriteString(`\f`)
			case '\n':
				output.WriteString(`\n`)
			case '\r':
				output.WriteString(`\r`)
			case '\t':
				output.WriteString(`\t`)
			default:
				output.WriteString(`\u00`)
				output.WriteByte(hexDigits[b>>4])
				output.WriteByte(hexDigits[b&0x0f])
			}
			i++
			start = i
			continue
		}
		r, size := utf8.DecodeRuneInString(value[i:])
		if r == utf8.RuneError && size == 1 {
			if start < i {
				output.WriteString(value[start:i])
			}
			output.WriteString("\ufffd")
			i += size
			start = i
			continue
		}
		if r == '\u2028' || r == '\u2029' {
			if start < i {
				output.WriteString(value[start:i])
			}
			if r == '\u2028' {
				output.WriteString(`\u2028`)
			} else {
				output.WriteString(`\u2029`)
			}
			i += size
			start = i
			continue
		}
		i += size
	}
	if start < len(value) {
		output.WriteString(value[start:])
	}
	output.WriteByte('"')
}

// JavaScript always enumerates array-index properties before other string
// properties. Canonical mode only changes the order of the remaining keys.
func orderedFields(source []Field, canonical bool) []Field {
	if len(source) <= 1 {
		return source
	}

	if !canonical {
		hasIndex := false
		for i := range source {
			key := source[i].Key
			if len(key) > 0 && key[0] >= '0' && key[0] <= '9' {
				if _, ok := arrayIndex(key); ok {
					hasIndex = true
					break
				}
			}
		}
		if !hasIndex {
			return source
		}
	}

	fields := slices.Clone(source)
	sort.SliceStable(fields, func(i, j int) bool {
		left, leftIndex := arrayIndex(fields[i].Key)
		right, rightIndex := arrayIndex(fields[j].Key)
		if leftIndex != rightIndex {
			return leftIndex
		}
		if leftIndex {
			return left < right
		}
		if canonical {
			return compareCanonicalKeys(fields[i].Key, fields[j].Key) < 0
		}
		return false
	})
	return fields
}

func isASCIIString(s string) bool {
	for i := 0; i < len(s); i++ {
		if s[i] >= utf8.RuneSelf {
			return false
		}
	}
	return true
}

func compareCanonicalKeys(a, b string) int {
	if isASCIIString(a) && isASCIIString(b) {
		return strings.Compare(a, b)
	}
	return slices.Compare(utf16.Encode([]rune(a)), utf16.Encode([]rune(b)))
}

func arrayIndex(key string) (uint64, bool) {
	const reservedIndex = uint64(1<<32 - 1)
	n := len(key)
	if n == 0 || n > 10 || key[0] < '0' || key[0] > '9' {
		return 0, false
	}
	if n > 1 && key[0] == '0' {
		return 0, false
	}
	var index uint64
	for i := 0; i < n; i++ {
		c := key[i]
		if c < '0' || c > '9' {
			return 0, false
		}
		index = index*10 + uint64(c-'0')
	}
	return index, index < reservedIndex
}
