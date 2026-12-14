set shell := ['bash', '-euo', 'pipefail', '-c']

package_dir := 'typeferry-ts'

# List repository-level release recipes.
default:
    @just --list --unsorted

# Install the exact Node.js and npm versions used by release recipes.
[private]
install-npm-toolchain:
    mise install

# Audit both independent npm lockfiles, including development dependencies.
audit-npm-dependencies:
    # Invoke npm through pinned Node; nested shells can select a host Node.
    cd {{ package_dir }} && mise exec -- node "$(mise which npm)" audit --audit-level=low
    cd template && mise exec -- node "$(mise which npm)" audit --audit-level=low

# Regenerate the checked-in TFTest IR v1 JSON Schema from its Zod source.
generate-ir-schema:
    cd {{ package_dir }} && mise exec -- node -e "import fs from 'node:fs'; import path from 'node:path'; import { generateIrJsonSchema } from './src/test/conformance/ir-schema.ts'; const out = path.resolve('../docs/conformance/schema/tftest-ir-v1.schema.json'); fs.mkdirSync(path.dirname(out), { recursive: true }); fs.writeFileSync(out, JSON.stringify(generateIrJsonSchema(), null, 2) + '\n');"

# Replay shared TFTest IR v1 conformance specs across all three backends.
verify-shared-fixtures:
    cd {{ package_dir }} && mise exec -- node "$(mise which npm)" run test:unit -- src/test/conformance/ir-schema.unit.spec.ts src/test/conformance/wire-driver.self-test.unit.spec.ts src/test/conformance/ir-unit-tables.unit.spec.ts src/test/conformance/ir-tier2-tables.unit.spec.ts
    cd typeferry-py && .venv/bin/python -m pytest tests/conformance
    cd typeferry-go && env -u GOROOT MISE_GO_SET_GOROOT=false go test -count=1 ./ejson ./redistransport ./runtime ./auth
    cd {{ package_dir }} && env -u GOROOT MISE_GO_SET_GOROOT=false TYPEFERRY_CONFORMANCE_TARGET=all ../scripts/run-with-redis.sh mise exec -- node "$(mise which npm)" run test:integration -- src/test/conformance/ir-protocol.integration.spec.ts

# Run stateful cross-runtime differential fuzz smoke seeds across TS, Python, and Go.
verify-differential-fuzz:
    cd {{ package_dir }} && env -u GOROOT MISE_GO_SET_GOROOT=false TYPEFERRY_CONFORMANCE_TARGET=all mise exec -- node "$(mise which npm)" run test:integration -- src/test/conformance/differential-fuzzer.integration.spec.ts

# Run the complete release verification and tarball package gate.
verify-release: install-npm-toolchain
    #!/usr/bin/env bash
    set -euo pipefail

    node_path="$(mise which node)"
    npm_path="$(mise which npm)"

    # Pin shebangs and nested npm commands as well as the parent interpreter.
    export PATH="$(dirname "$npm_path"):$(dirname "$node_path"):$PATH"

    test "$("$node_path" --version)" = "v24.19.0"
    test "$("$node_path" "$npm_path" --version)" = "11.17.0"

    cd {{ package_dir }}
    "$node_path" "$npm_path" ci --no-audit --no-fund
    "$node_path" "$npm_path" run lint
    "$node_path" "$npm_path" run typecheck
    ../scripts/run-with-mongodb.sh ../scripts/run-with-redis.sh "$node_path" "$npm_path" test
    "$node_path" "$npm_path" run build
    "$node_path" "$npm_path" run verify:consumer
    "$node_path" ../scripts/verify-release-package.mjs

# Check the standalone template against the latest published GitHub Release.
verify-template-release:
    #!/usr/bin/env bash
    set -euo pipefail

    curl --fail --silent --show-error --location --max-time 20 \
      https://api.github.com/repos/techstertech/typeferry/releases/latest |
      jq -er --slurpfile app template/package.json --slurpfile lock template/package-lock.json '
        (.tag_name | ltrimstr("v")) as $version |
        (.assets | map(select(.name == "typeferry-\($version).tgz")) | first.browser_download_url) as $url |
        $lock[0].packages as $packages |
        $packages["node_modules/typeferry"] as $installed |
        if ($url | not) then error("Missing release archive for \(.tag_name)")
        elif $app[0].dependencies.typeferry != $url or
             $packages[""].dependencies.typeferry != $url or
             $installed.resolved != $url or $installed.version != $version or
             (($installed.integrity // "") | length == 0)
        then error("Check template/package.json and package-lock.json against \($url)")
        else "Template matches \(.tag_name)" end
      '

# Typecheck and unit-test the TypeScript benchmark and CPU profiling harness.
test-benchmarks:
    mise exec -- ./typeferry-ts/node_modules/.bin/tsc -p scripts/benchmarks/tsconfig.json --noEmit
    mise exec -- node --test scripts/benchmarks/benchmarks.unit.spec.ts

# Build typeferry-ts and run the full TypeScript method call benchmark + CPU profile suite.
bench-ts *args:
    cd {{ package_dir }} && mise exec -- node "$(mise which npm)" run build
    mise exec -- node scripts/benchmarks/run-benchmarks.ts {{ args }}

# Run the reduced-iteration TypeScript benchmark suite (writes to .benchmarks/latest/).
bench-ts-quick *args:
    @if [ ! -f {{ package_dir }}/dist/server/index.js ]; then cd {{ package_dir }} && mise exec -- node "$(mise which npm)" run build; fi
    mise exec -- node scripts/benchmarks/run-benchmarks.ts --quick {{ args }}

# Compare two benchmark JSON snapshots and print throughput, latency, and phase deltas.
bench-compare baseline candidate *args:
    mise exec -- node scripts/benchmarks/compare-benchmarks.ts {{ baseline }} {{ candidate }} {{ args }}

# Build typeferry-ts (if missing) + typeferry-go bench server and run the full Go server benchmark.
bench-go *args:
    @if [ ! -f {{ package_dir }}/dist/server/index.js ]; then cd {{ package_dir }} && mise exec -- node "$(mise which npm)" run build; fi
    mise exec -- node scripts/benchmarks/run-benchmarks.ts --target go {{ args }}

# Run the reduced-iteration Go server benchmark suite (writes to .benchmarks/latest/).
bench-go-quick *args:
    @if [ ! -f {{ package_dir }}/dist/server/index.js ]; then cd {{ package_dir }} && mise exec -- node "$(mise which npm)" run build; fi
    mise exec -- node scripts/benchmarks/run-benchmarks.ts --target go --quick {{ args }}

# Run the TypeScript WebSocket channel fan-out benchmark suite (50/200/500 subscribers).
bench-fanout-ts *args:
    cd {{ package_dir }} && mise exec -- node "$(mise which npm)" run build
    mise exec -- node scripts/benchmarks/run-fanout-benchmarks.ts --target ts {{ args }}

# Run reduced-iteration TypeScript WebSocket channel fan-out benchmark suite.
bench-fanout-ts-quick *args:
    @if [ ! -f {{ package_dir }}/dist/server/index.js ]; then cd {{ package_dir }} && mise exec -- node "$(mise which npm)" run build; fi
    mise exec -- node scripts/benchmarks/run-fanout-benchmarks.ts --target ts --quick {{ args }}

# Run the Go WebSocket channel fan-out benchmark suite (50/200/500 subscribers).
bench-fanout-go *args:
    @if [ ! -f {{ package_dir }}/dist/server/index.js ]; then cd {{ package_dir }} && mise exec -- node "$(mise which npm)" run build; fi
    mise exec -- node scripts/benchmarks/run-fanout-benchmarks.ts --target go {{ args }}

# Run reduced-iteration Go WebSocket channel fan-out benchmark suite.
bench-fanout-go-quick *args:
    @if [ ! -f {{ package_dir }}/dist/server/index.js ]; then cd {{ package_dir }} && mise exec -- node "$(mise which npm)" run build; fi
    mise exec -- node scripts/benchmarks/run-fanout-benchmarks.ts --target go --quick {{ args }}

# Render a side-by-side TS vs Go WebSocket channel fan-out comparison Markdown report.
bench-fanout-compare ts_json go_json out_md:
    mise exec -- node scripts/benchmarks/run-fanout-benchmarks.ts --compare {{ ts_json }} {{ go_json }} {{ out_md }}
