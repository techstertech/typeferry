# Progressive TypeFerry documentation

Status: implementing

This extends the [application documentation](2026-09-03-application-framework-public-documentation.md)
and [agent guide](2026-09-03-agent-first-consumer-documentation.md) contracts.
Keep the guides authoritative for application usage and the protocol authoritative
for wire behavior. Preserve runtime behavior, packaging and public interfaces.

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
Revert the documentation commits to roll back. No data migration is necessary.
