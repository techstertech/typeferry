# TypeFerry Agent Instructions

TypeFerry is a multi-language monorepo implementing one wire protocol. Start with [docs/agents/README.md](docs/agents/README.md) to route the task to the correct authority, architecture page, runbook, and verification surface.

## Repository map

- `PROTOCOL.md` — normative cross-language wire protocol.
- `docs/conformance/` — normative fixture formats and shared executable examples.
- `typeferry-ts/` — TypeScript client, Node.js server, auth, React adapter, EJSON, and MongoDB extension. Follow `typeferry-ts/AGENTS.md`.
- `typeferry-py/` — Python server implementation. Follow `typeferry-py/AGENTS.md`.
- `typeferry-go/` — Approved Go server with local and remote parity gates passed; no release tag. Follow `typeferry-go/AGENTS.md`.
- `template/` — standalone TypeScript application template. Follow `template/AGENTS.md`.
- `specs/` — task specifications and executable implementation checklists.
- `decisions/` — durable architectural and workflow decisions.
- `docs/plans/` — historical, non-normative implementation plans.
- `RELEASING.md` — current release and publication status.

## Repository-wide contracts

- Treat `PROTOCOL.md` as authoritative for message envelopes, transports, EJSON tags, default methods, cache keys, authentication defaults, error codes, and event semantics.
- Update `PROTOCOL.md`, affected implementations, and shared conformance fixtures in the same change whenever wire behavior changes.
- Keep language implementations behaviorally aligned. A language-specific convenience API must not silently change the shared wire contract.
- Read the nearest `AGENTS.md` before modifying files under a package or template.
- Design tests before implementation and run the narrowest relevant suite first. Expand verification in proportion to the affected contract.
- Keep public APIs strongly typed. Do not weaken TypeScript or Python strictness, and preserve explicit Go types and error boundaries.
- React is the only maintained UI-framework adapter. Other UI frameworks integrate through the core TypeScript client unless a future architecture decision explicitly expands the supported adapter surface.
- Use semantic comments for non-obvious invariants and multiline API documentation for public or complex contracts.
- Keep documentation links and commands current when paths, scripts, exports, or behavior change.
- Use semantic commits with path-limited staging. Never bypass Git hooks unless the user explicitly requests it.
- Repository test and release commands may execute only test suites tracked by
  this repository. Never copy, discover, invoke, or encode a path to another
  repository's tests or checkout.
- Downstream compatibility validation belongs to the downstream repository. A
  consumer may install a packed TypeFerry artifact and run its own tests, but
  TypeFerry release tooling must remain consumer-agnostic.
- Keep this repository strictly isolated from downstream consumer apps: never
  encode consumer application names, accounts, signing teams, bundle IDs,
  domains, or product-specific conventions in TypeFerry code, tests, templates,
  specs, documentation, or skills.

## Cross-backend protocol and feature parity

- Treat [`PROTOCOL.md`](PROTOCOL.md) as the single source of truth for wire
  frames, transports, EJSON tags, default methods, cache keys, authentication,
  origin/rate-limit admission, error codes, and event/channel semantics.
- Every new server, transport, auth, security, or wire-protocol feature must be
  implemented with matching behavior across all three server backends
  (`typeferry-ts/src/server/`, `typeferry-py/`, and `typeferry-go/`) in the same
  change, accompanied by normative updates to `PROTOCOL.md` and shared
  `TFTest IR v1` conformance fixtures under `docs/conformance/specs/`.
- Verify cross-backend parity with `just verify-shared-fixtures` (and
  `just verify-differential-fuzz` for auth, channel, security, or lifecycle
  changes) alongside each affected package's test, lint, typecheck, and
  security-audit checks.
- Client-only browser and React modules (`typeferry/client`, `typeferry/react`,
  `typeferry/pwa`, `typeferry/sync`, `typeferry/offline`) must remain strictly
  additive over `PROTOCOL.md` and must never depend on undocumented backend-only
  behavior.
- Never land a server or protocol feature in only one backend silently. Any
  intentionally scoped exception (such as an optional database or third-party
  auth integration not targeted for every language) requires explicit user
  approval, a durable decision record, and explicit fixture capability gating.
- Before releasing or concluding repository-wide work, verify all GitHub Actions
  CI and Security jobs across TypeScript, Python, and Go (including toolchain
  and dependency vulnerability audits such as `govulncheck` and `npm audit`)
  are green on `main`.

## Documentation and template requirements

- When adding, changing, deprecating or removing a feature, update the affected
  documentation and examples in the same change. Check the package README,
  relevant guides, quickstart and template against the implementation and tests.
  If no public behavior changes, explain why no documentation update is needed.
- Keep the main README at 80–120 lines. Link detailed guidance from
  [the documentation index](docs/README.md) and [llms.txt](llms.txt).
  Update the [application skill](skills/typeferry/SKILL.md) and affected
  references when agent guidance changes. Keep optional features in separate
  references. Verify changed links, commands and examples before committing.
- Keep the template on the latest published stable TypeFerry GitHub Release.
  Check it after publication and before completing template changes with
  `just verify-template-release` from the root. Never pin an unpublished
  version, floating URL or local source. Follow [template/AGENTS.md](template/AGENTS.md)
  to resolve drift. Report a failed or unavailable check explicitly.

## Change routing

- Protocol or cross-language behavior: follow `docs/runbooks/protocol-changes.md`.
- Conformance failure: follow `docs/runbooks/diagnose-conformance-failure.md`.
- Dependency update: follow `docs/runbooks/update-dependency.md`.
- Release verification: follow `docs/runbooks/release-verification.md`.

Historical plans explain how the repository arrived at its current design. They do not override source, tests, `PROTOCOL.md`, scoped `AGENTS.md` files, or accepted decisions.
