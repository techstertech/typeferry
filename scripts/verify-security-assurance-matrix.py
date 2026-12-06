#!/usr/bin/env python3
"""Verify that docs/security/assurance-matrix.md matches live repository artifacts."""

from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

MATRIX_REL_PATH = Path("docs/security/assurance-matrix.md")
THREAT_MODEL_REL_PATH = Path("docs/security/threat-model.md")
CONFORMANCE_SPECS_REL_DIR = Path("docs/conformance/specs")
SECURITY_SPECS_REL_DIR = Path("docs/conformance/specs/protocol/security")
SEMGREP_RULES_REL_PATH = Path(".semgrep/typeferry-invariants.yml")
WORKFLOWS_REL_DIR = Path(".github/workflows")

ROW_ID_RE = re.compile(r"^TF-SEC-\d{3}$")
BACKTICK_TOKEN_RE = re.compile(r"`([^`]+)`")
SEMGREP_RULE_ID_RE = re.compile(r"^\s*-\s+id:\s*([A-Za-z0-9_.-]+)\s*$")
TOP_LEVEL_KEY_RE = re.compile(r"^([A-Za-z0-9_-]+):\s*(?:#.*)?$")
JOB_KEY_RE = re.compile(r"^  ([A-Za-z0-9_-]+):\s*(?:#.*)?$")

ALLOWED_PROOF_PREFIXES = ("ir:", "semgrep:", "ci:", "fuzz:", "test:")


def _collect_ir_specs(root: Path) -> tuple[set[str], set[str], list[str]]:
    all_ids: set[str] = set()
    security_ids: set[str] = set()
    errors: list[str] = []

    specs_dir = root / CONFORMANCE_SPECS_REL_DIR
    if not specs_dir.is_dir():
        return all_ids, security_ids, [f"Missing conformance directory: {CONFORMANCE_SPECS_REL_DIR}"]

    security_dir = (root / SECURITY_SPECS_REL_DIR).resolve()
    for spec_path in sorted(specs_dir.rglob("*.ir.json")):
        try:
            payload = json.loads(spec_path.read_text(encoding="utf-8"))
        except (OSError, json.JSONDecodeError) as exc:
            errors.append(f"Failed to parse IR spec {spec_path.relative_to(root)}: {exc}")
            continue

        spec_id = payload.get("id") if isinstance(payload, dict) else None
        if not isinstance(spec_id, str) or not spec_id:
            errors.append(f"Missing string 'id' in IR spec {spec_path.relative_to(root)}")
            continue

        all_ids.add(spec_id)
        if spec_path.resolve().parent == security_dir:
            security_ids.add(spec_id)

    return all_ids, security_ids, errors


def _collect_semgrep_rules(root: Path) -> tuple[set[str], list[str]]:
    rule_ids: set[str] = set()
    rules_path = root / SEMGREP_RULES_REL_PATH
    if not rules_path.is_file():
        return rule_ids, [f"Missing Semgrep rules file: {SEMGREP_RULES_REL_PATH}"]

    for line in rules_path.read_text(encoding="utf-8").splitlines():
        match = SEMGREP_RULE_ID_RE.match(line)
        if match:
            rule_ids.add(match.group(1))

    if not rule_ids:
        return rule_ids, [f"No Semgrep rule IDs found in {SEMGREP_RULES_REL_PATH}"]

    return rule_ids, []


def _collect_workflow_jobs(root: Path) -> tuple[dict[str, set[str]], list[str]]:
    jobs_by_workflow: dict[str, set[str]] = {}
    workflows_dir = root / WORKFLOWS_REL_DIR
    if not workflows_dir.is_dir():
        return jobs_by_workflow, [f"Missing workflows directory: {WORKFLOWS_REL_DIR}"]

    for wf_path in sorted(workflows_dir.glob("*.yml")):
        jobs: set[str] = set()
        in_jobs_section = False

        for line in wf_path.read_text(encoding="utf-8").splitlines():
            if not line.strip() or line.lstrip().startswith("#"):
                continue

            top_match = TOP_LEVEL_KEY_RE.match(line)
            if top_match:
                in_jobs_section = top_match.group(1) == "jobs"
                continue

            if in_jobs_section:
                job_match = JOB_KEY_RE.match(line)
                if job_match:
                    jobs.add(job_match.group(1))

        jobs_by_workflow[wf_path.name] = jobs

    return jobs_by_workflow, []


def _validate_proof_token(
    *,
    token: str,
    row_id: str,
    root: Path,
    ir_ids: set[str],
    semgrep_rules: set[str],
    workflow_jobs: dict[str, set[str]],
    referenced_ir: set[str],
    referenced_semgrep: set[str],
) -> list[str]:
    if token.startswith("ir:"):
        spec_id = token.removeprefix("ir:")
        if spec_id not in ir_ids:
            return [f"{row_id}: unknown TFTest IR spec id '{spec_id}'"]
        referenced_ir.add(spec_id)
        return []

    if token.startswith("semgrep:"):
        rule_id = token.removeprefix("semgrep:")
        if rule_id not in semgrep_rules:
            return [f"{row_id}: unknown Semgrep rule id '{rule_id}'"]
        referenced_semgrep.add(rule_id)
        return []

    if token.startswith("ci:"):
        target = token.removeprefix("ci:")
        if "#" not in target:
            return [f"{row_id}: malformed ci proof token '{token}' (expected ci:<file>#<job>)"]
        wf_name, job_id = target.split("#", 1)
        if wf_name not in workflow_jobs:
            return [f"{row_id}: missing workflow '{wf_name}' in {WORKFLOWS_REL_DIR}"]
        if job_id not in workflow_jobs[wf_name]:
            return [f"{row_id}: missing job '{job_id}' in workflow '{wf_name}'"]
        return []

    if token.startswith("fuzz:"):
        target = token.removeprefix("fuzz:")
        if "#" not in target:
            return [f"{row_id}: malformed fuzz proof token '{token}' (expected fuzz:<path>#<func>)"]
        rel_path, func_name = target.split("#", 1)
        fuzz_path = root / rel_path
        if not fuzz_path.is_file():
            return [f"{row_id}: missing fuzz target file '{rel_path}'"]
        content = fuzz_path.read_text(encoding="utf-8")
        if f"func {func_name}(" not in content:
            return [f"{row_id}: missing Go fuzz function '{func_name}' in '{rel_path}'"]
        return []

    if token.startswith("test:"):
        rel_path = token.removeprefix("test:")
        if not (root / rel_path).is_file():
            return [f"{row_id}: missing test or verification file '{rel_path}'"]
        return []

    return [
        (
            f"{row_id}: unsupported proof token '{token}' "
            f"(allowed prefixes: {', '.join(ALLOWED_PROOF_PREFIXES)})"
        )
    ]


def verify_assurance_matrix(root: Path) -> list[str]:
    """Validate docs/security/assurance-matrix.md against live repo files and specs."""
    errors: list[str] = []
    resolved_root = root.resolve()

    threat_model_path = resolved_root / THREAT_MODEL_REL_PATH
    matrix_path = resolved_root / MATRIX_REL_PATH
    if not threat_model_path.is_file():
        errors.append(f"Missing threat model document: {THREAT_MODEL_REL_PATH}")
    if not matrix_path.is_file():
        errors.append(f"Missing assurance matrix document: {MATRIX_REL_PATH}")
        return errors

    ir_ids, security_ir_ids, ir_errors = _collect_ir_specs(resolved_root)
    semgrep_rules, semgrep_errors = _collect_semgrep_rules(resolved_root)
    workflow_jobs, wf_errors = _collect_workflow_jobs(resolved_root)
    errors.extend(ir_errors)
    errors.extend(semgrep_errors)
    errors.extend(wf_errors)

    seen_row_ids: set[str] = set()
    referenced_ir: set[str] = set()
    referenced_semgrep: set[str] = set()

    for line_no, raw_line in enumerate(
        matrix_path.read_text(encoding="utf-8").splitlines(),
        start=1,
    ):
        stripped = raw_line.strip()
        if not stripped.startswith("| TF-SEC-"):
            continue

        cells = [cell.strip() for cell in stripped.strip("|").split("|")]
        if len(cells) != 5:
            errors.append(
                f"{MATRIX_REL_PATH}:{line_no}: expected 5 table columns, found {len(cells)}"
            )
            continue

        row_id, _category, _invariant, authority_cell, proofs_cell = cells
        if not ROW_ID_RE.match(row_id):
            errors.append(f"{MATRIX_REL_PATH}:{line_no}: invalid invariant ID '{row_id}'")
            continue

        if row_id in seen_row_ids:
            errors.append(f"{MATRIX_REL_PATH}:{line_no}: duplicate invariant ID '{row_id}'")
            continue
        seen_row_ids.add(row_id)

        authority_tokens = BACKTICK_TOKEN_RE.findall(authority_cell)
        if not authority_tokens:
            errors.append(f"{row_id}: Contract Authority column must reference at least one path")
        for auth_path in authority_tokens:
            if not (resolved_root / auth_path).exists():
                errors.append(f"{row_id}: missing contract authority path '{auth_path}'")

        proof_tokens = BACKTICK_TOKEN_RE.findall(proofs_cell)
        if not proof_tokens:
            errors.append(f"{row_id}: Executable Proofs column must contain at least one proof token")
            continue

        for token in proof_tokens:
            errors.extend(
                _validate_proof_token(
                    token=token,
                    row_id=row_id,
                    root=resolved_root,
                    ir_ids=ir_ids,
                    semgrep_rules=semgrep_rules,
                    workflow_jobs=workflow_jobs,
                    referenced_ir=referenced_ir,
                    referenced_semgrep=referenced_semgrep,
                )
            )

    if not seen_row_ids:
        errors.append(f"No TF-SEC-### invariant rows found in {MATRIX_REL_PATH}")

    unmapped_semgrep = sorted(semgrep_rules - referenced_semgrep)
    for rule_id in unmapped_semgrep:
        errors.append(
            f"Semgrep rule '{rule_id}' in {SEMGREP_RULES_REL_PATH} is not mapped in {MATRIX_REL_PATH}"
        )

    unmapped_security_ir = sorted(security_ir_ids - referenced_ir)
    for spec_id in unmapped_security_ir:
        errors.append(
            f"Security IR spec '{spec_id}' under {SECURITY_SPECS_REL_DIR} is not mapped in {MATRIX_REL_PATH}"
        )

    return errors


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--root",
        type=Path,
        default=Path(__file__).resolve().parents[1],
        help="Repository root directory to verify",
    )
    args = parser.parse_args(argv)

    errors = verify_assurance_matrix(args.root)
    if errors:
        for err in errors:
            print(f"ERROR: {err}", file=sys.stderr)
        return 1

    matrix_text = (args.root.resolve() / MATRIX_REL_PATH).read_text(encoding="utf-8")
    row_count = sum(1 for line in matrix_text.splitlines() if line.strip().startswith("| TF-SEC-"))
    print(f"Verified {row_count} security invariants in {MATRIX_REL_PATH}.")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
