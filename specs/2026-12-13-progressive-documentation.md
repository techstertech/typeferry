# Progressive TypeFerry documentation

Status: shipped

This extends the [application documentation](2026-09-03-application-framework-public-documentation.md)
and [agent guide](2026-09-03-agent-first-consumer-documentation.md) contracts.
Keep the guides authoritative for application usage and the protocol authoritative
for wire behavior. Preserve framework behavior, packaging and public interfaces. The example
application can change to demonstrate the documented behavior.

## Acceptance and verification

1. A new reader can run the example and trace one typed call in 80–120 README
   lines. Check the commands, code and expected result against the template.
2. Readers can find each public guide from the documentation index. Check local
   links and compare feature claims, release instructions and protocol examples
   with exports, source, tests and fixtures. Report unresolved differences.
3. An application agent can install one directory and select references by task
   and installed features. Validate the skill and review representative routes
   without relying on the repository checkout after installation.
4. Agent instructions require documentation updates alongside feature changes.
   The template tracks the latest published stable archive. Verify that a stale
   pin fails the release check and a synchronized install passes application checks.

Historical records are outside this review.
Revert the relevant commits in reverse order to roll back. Restore the
template manifest and lockfile together. No data migration is necessary.

## Verification at handoff

1. Passed (8299095, 698caf4, efcad15, a84544d). The README has 102 lines.
   A clean template install and type check passed. In two Chromium tabs
   against the built server, one submission appeared in both tabs without
   reloading. The first attempt exposed a missing subscription. The browser
   regression test now supplies the same token-only context as the app.
2. Passed for the reviewed examples (8195b2b, 2424301, c6969ba, 422e22f).
   Local link and heading checks passed. Four targeted protocol suites passed
   188 tests. Strict checks covered 30 TypeScript guide examples. Eight
   context-dependent fragments were excluded. The Python example ran.
   Full cross-language and external service suites were outside this check.
3. Passed (f552b53, 698caf4). Copied the skill into a temporary application
   and validated it with `quick_validate.py`. Independent event and offline
   cleanup trials each opened the entry file and one reference.
4. Passed (a7803cb, de979cd, 20622f0). `just verify-template-release` rejected
   0.28.0 and accepted the published 0.38.0 archive. In the template,
   `npm run test:unit`, `npm run test:integration` and `npm run test:browser`
   passed 17 tests. `npm run format:check`, `npm run lint`, `npm run typecheck`,
   `npm run build` and `npm audit --audit-level=low` passed.
