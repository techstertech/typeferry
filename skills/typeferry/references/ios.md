# Capacitor iOS

Inspect `client.targets.ios` in `typeferry.config.ts`, including the HTTPS
backend origin, Xcode target and scheme. Keep `typeferry/native` behind
the native boundary, and use `createLazyNativePlugin` for custom plugins so
web chunks do not import `@capacitor/core` statically. Reuse the configured
client and session handoff. Keep credentials out of URLs and browser storage.

Use the installed CLI help for native commands. Verify the web build and
the requested simulator flow separately. Signing and upload are separate actions.
