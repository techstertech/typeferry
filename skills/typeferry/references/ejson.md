# Extended JSON values

Use `EJSON.stringify` and `EJSON.parse` from `typeferry/ejson` when encoding
values yourself. Pass supported values directly to remote calls and events.
Avoid double encoding. Test round trips for the actual data types.

Validate decoded inputs. For custom values check that every peer knows the
same tag and representation before changing a converter.
