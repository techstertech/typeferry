---
status: active
project: typeferry
project-root: /Users/leonardo/Repositories/typeferry
created: 2026-12-02
updated: 2026-12-02
owner: repository security and CI
---

# Security CI Hardening and Supply-Chain Trust

Raise TypeFerry's automated security assurance across repository policy,
CI/CD orchestration, dependency integrity, release provenance, static analysis,
and untrusted parser resilience without adding package runtime dependencies.

## Scope and boundaries

```text
  Tier 1 (Baseline & Audits)
    ├── SECURITY.md + .github/dependabot.yml + GitHub native security settings
    ├── .github/workflows/security.yml (Zizmor, Gitleaks, Dependency Review,
    │   OSV-Scanner, scheduled npm/pip/Go audits)
    ├── .github/workflows/scorecard.yml (OpenSSF Scorecard -> SARIF)
    └── npm audit signatures in ci.yml

  Tier 2 (Supply Chain & Release Trust)
    ├── scripts/verify-install-scripts.mjs (npm lockfile lifecycle-script allowlist)
    ├── step-security/harden-runner (egress audit) on ci.yml and release.yml
    └── release.yml: SPDX SBOM generation + SLSA build provenance & SBOM
        attestations (actions/attest-build-provenance, actions/attest-sbom)

  Tier 3 (SAST & Parser Resilience)
    ├── Python: Ruff `S` (flake8-bandit) security rules
    ├── Go: SHA-256-verified gosec static analysis in ci-go
    ├── Fuzzing: native Go fuzz targets (ejson, websocket, auth, httptransport)
    │   in security.yml + deterministic TypeScript and Python EJSON fuzz suites
    └── Custom Semgrep TypeFerry invariant rules (.semgrep/typeferry-invariants.yml)
```

- Wire protocol envelopes, public runtime APIs, persisted formats, and shared
  conformance fixtures do not change.
- No new production or development dependencies are added to `typeferry-ts`,
  `template`, `typeferry-py`, or `typeferry-go` manifests.
- All third-party GitHub Actions are pinned to immutable 40-character commit
  SHAs; downloaded CLI binaries (`gitleaks`, `gosec`) verify exact SHA-256
  digests before execution.
- Workflow-level `permissions` stay restricted to `contents: read`; write
  permissions are granted only to the narrowest job that requires them.

## Acceptance criteria

1. **Tier 1 baseline:** `SECURITY.md`, `.github/dependabot.yml`,
   `.github/workflows/security.yml`, and `.github/workflows/scorecard.yml`
   exist, parse as valid YAML, pin every action by full commit SHA, and enforce
   least-privilege permissions. GitHub repository secret scanning, push
   protection, and Dependabot security updates are enabled where authorized.
2. **Tier 2 release trust and install-script guard:**
   `scripts/verify-install-scripts.mjs` enforces an explicit allowlist of
   `hasInstallScript` packages across `typeferry-ts/package-lock.json` and
   `template/package-lock.json` and fails on unexpected additions.
   `.github/workflows/release.yml` generates an SPDX SBOM, attests SLSA build
   provenance and SBOM for `typeferry-<version>.tgz`, attaches the SBOM to the
   GitHub Release, and runs `step-security/harden-runner`.
3. **Tier 3 code security and fuzzing:**
   - `typeferry-py` passes `ruff check .` with `S` rules enabled.
   - `typeferry-go` passes `gosec` with zero unresolved findings and runs
     native Go fuzz targets across `ejson`, `websocket`, `auth`, and
     `httptransport`.
   - `typeferry-ts` and `typeferry-py` pass deterministic parser-fuzz tests
     covering prototype keys, deep nesting, non-finite numbers, and malformed
     wire payloads.
   - `.semgrep/typeferry-invariants.yml` validates TypeFerry's key security
     invariants cleanly in CI.
4. **End-to-end verification:** Repository contract tests (`pytest scripts`),
   language suites, and hosted GitHub Actions (`CI`, `CodeQL`, `Security`,
   `Scorecard`) pass on `main` with zero open CodeQL alerts.

## Rollback

Each tier lands in its own atomic commit. Revert the relevant commit(s) to roll
back an individual tier without affecting earlier tiers or runtime packages.

## Verification results

Pending implementation and execution.
