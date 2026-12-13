# MongoDB collections

Use `typeferry/mongodb` on the server. The application owns the driver
client and closes observers before shutdown. Register schemas and indexes
before serving requests. Validate selectors and projections. Add the
authenticated owner to the server-side filter for reads and writes.

Emit invalidations after acknowledged writes. Test change streams against
a replica set. Check subscription cleanup and isolation between owners.
