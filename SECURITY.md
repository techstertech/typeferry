# Security Policy

TypeFerry treats security vulnerabilities in the wire protocol, TypeScript
client and server, Python server, Go server, application template, and CI/CD
pipelines as top-priority defects.

## Supported Versions

| Component | Supported Version | Status |
|---|---|---|
| TypeScript (`typeferry-ts`) | Latest `v*` GitHub Release tarball | Supported |
| Python (`typeferry-py`) | `main` branch | Supported |
| Go (`typeferry-go`) | `main` branch | Supported |
| Application Template (`template`) | `main` branch | Supported |

Older `typeferry` releases are not backported; upgrade to the latest verified
GitHub Release tarball.

## Reporting a Vulnerability

Do **not** open a public GitHub issue for suspected security vulnerabilities.

Report vulnerabilities privately through GitHub Security Advisories:

- [Report a vulnerability privately](https://github.com/techstertech/typeferry/security/advisories/new)

Include:

- Affected package(s), file path(s), and version or commit SHA.
- Reproduction steps, proof-of-concept input, or a failing test case.
- Impact assessment (authentication bypass, privilege escalation, denial of
  service, secret disclosure, or supply-chain impact).

### Response Targets

- **Acknowledgement:** within 72 hours.
- **Initial triage and severity assessment:** within 7 days.
- **Remediation and coordinated disclosure:** targeted within 30 days for
  critical and high severity issues, or sooner when an exploit is active.

## Verifying Release Artifacts

TypeScript releases are distributed exclusively as verified tarballs on
[GitHub Releases](https://github.com/techstertech/typeferry/releases), never
on `registry.npmjs.org`. Each release includes:

- `typeferry-<version>.tgz`
- `typeferry-<version>.tgz.sha256` (SHA-256 checksum)
- `typeferry-<version>.tgz.spdx.json` (SPDX Software Bill of Materials)
- Cryptographic SLSA build provenance and SBOM attestations verifiable with the
  GitHub CLI:

```sh
gh attestation verify typeferry-<version>.tgz --repo techstertech/typeferry
gh attestation verify typeferry-<version>.tgz \
  --repo techstertech/typeferry \
  --predicate-type https://spdx.dev/Document
```

## Threat Model and Assurance Matrix

TypeFerry's trust boundaries, shared framework/host responsibilities, and
mapping from security invariants to executable CI and conformance proofs live in:

- [Threat Model](docs/security/threat-model.md)
- [Security Assurance Matrix](docs/security/assurance-matrix.md)
- [Third-Party Audit Readiness Brief](docs/security/audit-readiness.md)
- [Isolated Reference-App DAST Harness Runbook](docs/runbooks/security-dast-harness.md)
