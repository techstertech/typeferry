"""Unit and contract tests for scripts/verify-security-assurance-matrix.py."""

from __future__ import annotations

import importlib.util
import json
import subprocess
import sys
from pathlib import Path
from types import ModuleType

ROOT = Path(__file__).resolve().parents[1]
VERIFIER_PATH = ROOT / "scripts" / "verify-security-assurance-matrix.py"


def _load_verifier() -> ModuleType:
    spec = importlib.util.spec_from_file_location("verify_security_assurance_matrix", VERIFIER_PATH)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


def _write_synthetic_repo(root: Path) -> None:
    (root / "PROTOCOL.md").write_text("# Protocol\n", encoding="utf-8")
    (root / "docs" / "security").mkdir(parents=True)
    (root / "docs" / "security" / "threat-model.md").write_text("# Threat Model\n", encoding="utf-8")

    sec_specs = root / "docs" / "conformance" / "specs" / "protocol" / "security"
    sec_specs.mkdir(parents=True)
    (sec_specs / "010-sample.ir.json").write_text(
        json.dumps({"schemaVersion": 1, "kind": "protocol-scenario", "id": "security.sample"}),
        encoding="utf-8",
    )

    (root / ".semgrep").mkdir(parents=True)
    (root / ".semgrep" / "typeferry-invariants.yml").write_text(
        "rules:\n  - id: sample-semgrep-rule\n    severity: ERROR\n",
        encoding="utf-8",
    )

    (root / ".github" / "workflows").mkdir(parents=True)
    (root / ".github" / "workflows" / "security.yml").write_text(
        "name: Security\non: [push]\npermissions:\n  contents: read\njobs:\n  semgrep:\n    runs-on: ubuntu-24.04\n",
        encoding="utf-8",
    )

    (root / "typeferry-go" / "ejson").mkdir(parents=True)
    (root / "typeferry-go" / "ejson" / "fuzz_test.go").write_text(
        "package ejson\nfunc FuzzSample(f *testing.F) {}\n",
        encoding="utf-8",
    )

    (root / "tests").mkdir(parents=True)
    (root / "tests" / "sample.test.ts").write_text("// test\n", encoding="utf-8")

    (root / "docs" / "security" / "assurance-matrix.md").write_text(
        "| ID | Threat Category | Security Invariant | Contract Authority | Executable Proofs |\n"
        "|---|---|---|---|---|\n"
        "| TF-SEC-001 | Sample | Sample invariant | `PROTOCOL.md` | `ir:security.sample` `semgrep:sample-semgrep-rule` `ci:security.yml#semgrep` `fuzz:typeferry-go/ejson/fuzz_test.go#FuzzSample` `test:tests/sample.test.ts` |\n",
        encoding="utf-8",
    )


def test_real_repository_assurance_matrix_passes() -> None:
    verifier = _load_verifier()
    assert verifier.verify_assurance_matrix(ROOT) == []

    result = subprocess.run(
        [sys.executable, str(VERIFIER_PATH)],
        cwd=ROOT,
        check=False,
        capture_output=True,
        text=True,
    )
    assert result.returncode == 0, result.stderr
    assert "Verified" in result.stdout


def test_detects_missing_targets_and_unmapped_invariants(tmp_path: Path) -> None:
    verifier = _load_verifier()
    _write_synthetic_repo(tmp_path)
    assert verifier.verify_assurance_matrix(tmp_path) == []

    matrix_path = tmp_path / "docs" / "security" / "assurance-matrix.md"
    baseline = matrix_path.read_text(encoding="utf-8")

    try:
        # 1. Missing test file path.
        matrix_path.write_text(
            baseline.replace("test:tests/sample.test.ts", "test:tests/missing.test.ts"),
            encoding="utf-8",
        )
        assert any("missing test or verification file" in err for err in verifier.verify_assurance_matrix(tmp_path))

        # 2. Unknown IR spec ID.
        matrix_path.write_text(
            baseline.replace("ir:security.sample", "ir:security.unknown"),
            encoding="utf-8",
        )
        errs = verifier.verify_assurance_matrix(tmp_path)
        assert any("unknown TFTest IR spec id" in err for err in errs)
        assert any("not mapped" in err for err in errs)

        # 3. Unknown Semgrep rule ID.
        matrix_path.write_text(
            baseline.replace("semgrep:sample-semgrep-rule", "semgrep:missing-rule"),
            encoding="utf-8",
        )
        errs = verifier.verify_assurance_matrix(tmp_path)
        assert any("unknown Semgrep rule id" in err for err in errs)
        assert any("sample-semgrep-rule" in err for err in errs)

        # 4. Unknown CI workflow job.
        matrix_path.write_text(
            baseline.replace("ci:security.yml#semgrep", "ci:security.yml#nonexistent"),
            encoding="utf-8",
        )
        assert any("missing job 'nonexistent'" in err for err in verifier.verify_assurance_matrix(tmp_path))

        # 5. Missing Go fuzz function.
        matrix_path.write_text(
            baseline.replace("#FuzzSample", "#FuzzMissing"),
            encoding="utf-8",
        )
        assert any("missing Go fuzz function 'FuzzMissing'" in err for err in verifier.verify_assurance_matrix(tmp_path))

        # 6. Duplicate ID and empty proof cell.
        matrix_path.write_text(
            baseline
            + "| TF-SEC-001 | Dup | Dup | `PROTOCOL.md` | `test:tests/sample.test.ts` |\n"
            + "| TF-SEC-002 | Empty | Empty | `PROTOCOL.md` | none |\n",
            encoding="utf-8",
        )
        errs = verifier.verify_assurance_matrix(tmp_path)
        assert any("duplicate invariant ID 'TF-SEC-001'" in err for err in errs)
        assert any("must contain at least one proof token" in err for err in errs)
    finally:
        matrix_path.write_text(baseline, encoding="utf-8")
