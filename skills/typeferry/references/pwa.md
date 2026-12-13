# Service workers

Keep browser registration code in `typeferry/pwa` and worker handlers in
`typeferry/pwa/sw`. Inspect the existing worker entry and cache scope
before changing activation. Test an update with an open tab and verify
that cached responses never expose another user's data.
