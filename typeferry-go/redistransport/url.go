package redistransport

import (
	"context"
	"errors"
	"net/url"

	"github.com/leonardoventurini/typeferry/typeferry-go/runtime"
	"github.com/redis/go-redis/v9"
)

const (
	redisSchemePrefix   = "redis://"
	redissSchemePrefix  = "rediss://"
	valkeySchemePrefix  = "valkey://"
	valkeysSchemePrefix = "valkeys://"
)

// NormalizeURL rewrites an ASCII case-insensitive leading valkey:// or
// valkeys:// scheme to redis:// or rediss:// per PROTOCOL.md section 2.3.
//
// Credentials, IPv6 host literals, ports, database paths, query parameters,
// and fragments remain untouched byte-for-byte. Non-ASCII prefixes (such as
// Unicode Kelvin sign U+212A) and unrecognized schemes remain unmodified so
// ParseURL fails closed.
func NormalizeURL(rawURL string) string {
	if hasASCIIPrefixFold(rawURL, valkeysSchemePrefix) {
		return redissSchemePrefix + rawURL[len(valkeysSchemePrefix):]
	}

	if hasASCIIPrefixFold(rawURL, valkeySchemePrefix) {
		return redisSchemePrefix + rawURL[len(valkeySchemePrefix):]
	}

	return rawURL
}

// ParseURL normalizes Valkey URL schemes and parses the resulting URL into
// go-redis connection options, redacting any embedded credentials from errors.
func ParseURL(rawURL string) (*redis.Options, error) {
	opts, err := redis.ParseURL(NormalizeURL(rawURL))
	if err != nil {
		return nil, redactURLError(err)
	}
	return opts, nil
}

func redactURLError(err error) error {
	var urlErr *url.Error
	if errors.As(err, &urlErr) {
		return &url.Error{Op: urlErr.Op, URL: "[REDACTED]", Err: urlErr.Err}
	}
	return err
}

// ConnectURL parses rawURL (supporting redis://, rediss://, valkey://,
// valkeys://, and unix://) and connects a dedicated pub/sub transport client.
func ConnectURL(ctx context.Context, server *runtime.Server, rawURL string) (*Client, error) {
	return ConnectURLWithOptions(ctx, server, rawURL, Options{})
}

// ConnectURLWithOptions parses rawURL and connects a dedicated pub/sub
// transport client with transport-level envelope signing options.
func ConnectURLWithOptions(
	ctx context.Context,
	server *runtime.Server,
	rawURL string,
	transportOptions Options,
) (*Client, error) {
	if server == nil {
		return nil, errors.New("Redis transport requires a server and options")
	}

	options, err := ParseURL(rawURL)
	if err != nil {
		return nil, err
	}

	return ConnectWithOptions(ctx, server, options, transportOptions)
}

func hasASCIIPrefixFold(value, lowerASCIIPrefix string) bool {
	if len(value) < len(lowerASCIIPrefix) {
		return false
	}

	for index := 0; index < len(lowerASCIIPrefix); index++ {
		ch := value[index]
		if ch >= 'A' && ch <= 'Z' {
			ch += 'a' - 'A'
		}

		if ch != lowerASCIIPrefix[index] {
			return false
		}
	}

	return true
}
