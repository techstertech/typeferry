"""Contract tests for repository security baselines and GitHub workflows."""

from __future__ import annotations

import re
from pathlib import Path

import yaml

ROOT = Path(__file__).resolve().parents[1]
WORKFLOWS_DIR = ROOT / ".github" / "workflows"
FULL_SHA_ACTION_RE = re.compile(r"^[^@]+@[0-9a-f]{40}$")


def _load_yaml(path: Path) -> dict[str, object]:
    with path.open(encoding="utf-8") as handle:
        loaded = yaml.load(handle, Loader=yaml.BaseLoader)
    assert isinstance(loaded, dict), f"{path} must parse as a YAML mapping"
    return loaded


def _iter_uses(workflow: dict[str, object]) -> list[str]:
    uses: list[str] = []
    jobs = workflow.get("jobs")
    assert isinstance(jobs, dict)
    for job in jobs.values():
        if not isinstance(job, dict):
            continue
        job_uses = job.get("uses")
        if isinstance(job_uses, str):
            uses.append(job_uses)
        steps = job.get("steps")
        if isinstance(steps, list):
            for step in steps:
                if isinstance(step, dict) and isinstance(step.get("uses"), str):
                    uses.append(step["uses"])
    return uses


def test_all_workflows_pin_actions_by_full_sha_and_restrict_top_level_permissions() -> None:
    workflow_files = sorted(WORKFLOWS_DIR.glob("*.yml"))
    assert workflow_files, "expected GitHub Actions workflow files"

    for workflow_path in workflow_files:
        workflow = _load_yaml(workflow_path)
        assert workflow.get("permissions") == {"contents": "read"}, (
            f"{workflow_path.name} must restrict top-level permissions to contents: read"
        )
        for ref in _iter_uses(workflow):
            if ref.startswith("./"):
                continue
            assert FULL_SHA_ACTION_RE.match(ref), (
                f"{workflow_path.name} action {ref!r} must pin a full 40-char commit SHA"
            )


def test_security_policy_and_dependabot_exist() -> None:
    security_md = (ROOT / "SECURITY.md").read_text(encoding="utf-8")
    assert "security/advisories/new" in security_md
    assert "gh attestation verify" in security_md

    dependabot = _load_yaml(ROOT / ".github" / "dependabot.yml")
    assert dependabot["version"] == "2"
    updates = dependabot["updates"]
    assert isinstance(updates, list)
    pairs = {
        (entry["package-ecosystem"], entry["directory"])
        for entry in updates
        if isinstance(entry, dict)
    }
    assert {
        ("github-actions", "/"),
        ("npm", "/typeferry-ts"),
        ("npm", "/template"),
        ("gomod", "/typeferry-go"),
        ("pip", "/typeferry-py"),
    } <= pairs


def test_security_and_scorecard_workflows_cover_tier1_controls() -> None:
    security = _load_yaml(WORKFLOWS_DIR / "security.yml")
    security_jobs = security["jobs"]
    assert isinstance(security_jobs, dict)
    assert {
        "zizmor",
        "gitleaks",
        "dependency-review",
        "osv-scanner",
        "scheduled-audits",
    } <= set(security_jobs)

    security_text = (WORKFLOWS_DIR / "security.yml").read_text(encoding="utf-8")
    assert "sha256sum -c -" in security_text
    assert ".gitleaks.toml" in security_text

    scorecard = _load_yaml(WORKFLOWS_DIR / "scorecard.yml")
    scorecard_jobs = scorecard["jobs"]
    assert isinstance(scorecard_jobs, dict)
    analysis = scorecard_jobs["analysis"]
    assert isinstance(analysis, dict)
    assert analysis["permissions"] == {
        "security-events": "write",
        "id-token": "write",
        "contents": "read",
    }
