# Isolated Reference-App DAST Harness Runbook

## Purpose

Run optional grey-box Dynamic Application Security Testing (DAST) against an ephemeral, containerized TypeFerry reference application (`template/`) using synthetic credentials and strict container isolation. Use this procedure to validate HTTP, WebSocket, WorkOS AuthKit BFF/native flows, and SQLite live boundaries without exposing developer workstations or real networks.

## Preconditions and authorization

- Obtain explicit maintainer authorization before executing automated active scanners, even locally.
- Verify Docker is available (`docker info >/dev/null`) and choose a free loopback port outside any host reverse-proxy reservations (never bind TCP ports `80` or `443`).
- Review [`docs/security/threat-model.md`](../security/threat-model.md) and [`docs/security/audit-readiness.md`](../security/audit-readiness.md) so scanner rules target real TypeFerry boundaries (`POST /__h`, `/typeferry-ws`, `/auth/*`, `/native/*`, `/ws-ticket`).

## Safety boundaries

- **Zero unverified offensive agent images on developer hosts:** Do **not** run unverified third-party autonomous pentest forks (such as forked ARTEX agents or unreviewed container images) directly on developer workstations, with host filesystem access, or against external hosts. Only run digest-pinned, inspectable tools or scripted loopback HTTP/WS probes inside an isolated container network.
- **No host mounts into target or scanner containers:** Pass configuration exclusively via ephemeral environment variables. Output reports only to a dedicated disposable directory (e.g., `/tmp/typeferry-dast-<run-id>`) when explicitly mounted read-write for logs.
- **Internal network / loopback-only exposure:** Bind published ports strictly to `127.0.0.1:<ephemeral-port>:8002`, or keep scanner and target solely on an `--internal` Docker bridge network (`typeferry-dast-net`) with zero outbound Internet egress.
- **Synthetic credentials and data only:** Generate throwaway random cookie secrets and signing keys per run. Use `createFakeWorkOS` (`typeferry/workos/testing` / [`typeferry-ts/src/workos/testing/fake-workos.ts`](../../typeferry-ts/src/workos/testing/fake-workos.ts)) instead of live WorkOS API keys or real customer accounts. Never mount `.env` files, SSH keys, cloud credentials, or production databases.

## Procedure

1. **Create an isolated network and disposable workspace:**

   ```sh
   run_id="dast-$(date -u +%Y%m%dT%H%M%SZ)"
   work_dir="$(mktemp -d "/tmp/typeferry-${run_id}.XXXXXX")"
   docker network create --internal "typeferry-dast-net-${run_id}"
   ```

2. **Start isolated backing stores inside the network (no host volume mounts):**

   Use the same replica-set flags as [`template/compose.yaml`](../../template/compose.yaml) with a digest-pinned MongoDB image from [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) and ephemeral container storage (`--rm`, no persistent named volume):

   ```sh
   docker run -d --rm \
     --name "typeferry-dast-mongo-${run_id}" \
     --network "typeferry-dast-net-${run_id}" \
     --network-alias mongodb \
     mongo:7.0@sha256:8bb4442761a63a8dda452744082cdac9644b429807eb977b42324a63cef59ca4 \
     mongod --replSet rs0 --bind_ip_all --setParameter indexBuildMinAvailableDiskSpaceMB=50
   ```

   Wait until `mongosh` initializes `rs0` on the ephemeral MongoDB container, and optionally start the digest-pinned `redis:7.4-alpine@sha256:...` sidecar from [`.github/workflows/ci.yml`](../../.github/workflows/ci.yml) and [`.github/workflows/release.yml`](../../.github/workflows/release.yml) when exercising `clusterRevocation` or Redis transport rate limits.

3. **Build and launch the containerized `template/` target:**

   Build from [`template/Dockerfile`](../../template/Dockerfile) (which already pins `node:26.5.1-bookworm-slim@sha256:...` and runs as non-root `USER node`) and start the container attached to the internal network using the variables required by [`template/server/config/environment.ts`](../../template/server/config/environment.ts):

   ```sh
   docker build -t "typeferry-dast-target:${run_id}" ./template

   ephemeral_secret="$(openssl rand -hex 32)"
   docker run -d --rm \
     --name "typeferry-dast-app-${run_id}" \
     --network "typeferry-dast-net-${run_id}" \
     --network-alias app \
     --cap-drop ALL \
     --security-opt no-new-privileges \
     -e NODE_ENV=production \
     -e PORT=8002 \
     -e CLIENT_ORIGIN="http://app:8002" \
     -e DATABASE_URL="mongodb://mongodb:27017/typeferry_dast?replicaSet=rs0" \
     -e SAMPLE_AUTH_TOKEN="${ephemeral_secret}" \
     "typeferry-dast-target:${run_id}"
   ```

   When testing WorkOS BFF/native flows or SQLite live queries in a custom harness container, wire [`createFakeWorkOS`](../../typeferry-ts/src/workos/testing/fake-workos.ts) instead of live OAuth endpoints and seed only synthetic fixture records.

4. **Execute bounded DAST checks inside the internal network:**

   Run an approved, digest-pinned open-source HTTP/WebSocket scanner or scripted security probe container attached exclusively to `typeferry-dast-net-${run_id}` targeting `http://app:8002`:
   - Enforce a hard wall-clock timeout (`timeout 15m ...`) and cap scanner concurrency so resource exhaustion probes do not starve the host Docker daemon.
   - Exercise high-value grey-box scenarios alongside HTTP fuzzing:
     - Cross-origin `POST /__h` and `/typeferry-ws` upgrade probes (`Origin` mismatch, duplicate `Origin`, `?token=` when `allowQueryToken: false`).
     - WorkOS native `POST` CSRF checks (`Sec-Fetch-Site: cross-site`, missing/mismatched `Referer`), single-use WS ticket replay, expired-JWT `POST /logout` revocation, and open-redirect attempts.
     - Malformed EJSON payloads (`__proto__`, `$escape`, deep recursion > 128) and oversized WebSocket frames (> max frame size).

## Verification

- Inspect target container logs (`docker logs "typeferry-dast-app-${run_id}"`) and `/healthz` to confirm the server handled malformed traffic cleanly without crashes, OOM kills, or leaked stack traces / secrets.
- Confirm no container mounted sensitive host paths (`docker inspect ... --format '{{json .Mounts}}'`).
- Convert any confirmed vulnerability into a permanent, deterministic regression test:
  - Protocol-wide or cross-runtime issues: author a `TFTest IR v1` spec under `docs/conformance/specs/protocol/security/` following [`docs/runbooks/protocol-changes.md`](protocol-changes.md).
  - Plugin-specific issues (WorkOS, SQLite live, dev proxy): add a targeted `*.unit.spec.ts` / `*.integration.spec.ts` test and, when statically enforceable, a rule in [`.semgrep/typeferry-invariants.yml`](../../.semgrep/typeferry-invariants.yml).
- Update [`docs/security/assurance-matrix.md`](../security/assurance-matrix.md) and run `python3 scripts/verify-security-assurance-matrix.py`.

## Recovery and cleanup

Always run cleanup unconditionally in a `trap` or final teardown block, even when checks fail:

```sh
docker rm -f "typeferry-dast-app-${run_id}" "typeferry-dast-mongo-${run_id}" 2>/dev/null || true
docker network rm "typeferry-dast-net-${run_id}" 2>/dev/null || true
docker rmi "typeferry-dast-target:${run_id}" 2>/dev/null || true
rm -rf "${work_dir}"
```

Verify no orphaned DAST containers, images, or internal networks remain (`docker ps -a`, `docker network ls`).

## Escalation

If DAST uncovers an exploitable vulnerability on `main` or in a published tarball (`v0.21.0`):

1. Do **not** commit exploit payloads to public pull requests before mitigation is ready.
2. Open or update a private advisory per [`SECURITY.md`](../../SECURITY.md) (`https://github.com/techstertech/typeferry/security/advisories/new`).
3. If remediation alters wire envelopes, default error codes, or cross-language behavior, escalate via [`docs/runbooks/protocol-changes.md`](protocol-changes.md) and update `typeferry-ts`, `typeferry-py`, and `typeferry-go` together.
