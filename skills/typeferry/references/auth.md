# Sessions and authentication

Keep server code in `typeferry/auth/server` and client recovery in
`typeferry/auth/client` when supported by the installed version. Follow the
existing session owner. Keep secrets on the server and allow only required
origins and context keys.

Resolve the authenticated identity server-side. Validate authorization for each
resource, including events. Test expiry, rejected refresh and logout. Verify
that stale requests cannot repopulate the previous user's data.
