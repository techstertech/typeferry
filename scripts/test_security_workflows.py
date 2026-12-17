"""Contract tests for repository security baselines and GitHub workflows."""

from __future__ import annotations

import json
import os
import re
import subprocess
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
        "fuzz-go",
        "fuzz-multi-runtime",
        "semgrep",
        "assurance-matrix",
    } <= set(security_jobs)

    fuzz_multi_runtime = security_jobs["fuzz-multi-runtime"]
    assert isinstance(fuzz_multi_runtime, dict)
    assert fuzz_multi_runtime.get("permissions") == {"contents": "read"}
    assert (
        fuzz_multi_runtime.get("if")
        == "github.event_name == 'schedule' || github.event_name == 'workflow_dispatch'"
    )

    semgrep_rules = _load_yaml(ROOT / ".semgrep" / "typeferry-invariants.yml")
    rules = semgrep_rules.get("rules")
    assert isinstance(rules, list) and len(rules) >= 5

    security_text = (WORKFLOWS_DIR / "security.yml").read_text(encoding="utf-8")
    assert "sha256sum -c -" in security_text
    assert ".gitleaks.toml" in security_text
    assert "npm install --global" not in security_text
    assert "--require-hashes" in security_text
    assert "semgrep/semgrep:1.187.0@sha256:" in security_text

    dockerfile_text = (ROOT / "template" / "Dockerfile").read_text(encoding="utf-8")
    from_lines = [line for line in dockerfile_text.splitlines() if line.startswith("FROM ")]
    assert from_lines and all("@sha256:" in line for line in from_lines)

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


def test_install_script_guard_passes_current_lockfiles_and_rejects_unexpected(
    tmp_path: Path,
) -> None:
    node = subprocess.run(
        ["mise", "exec", "--", "node", "-p", "process.execPath"],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    script = ROOT / "scripts" / "verify-install-scripts.mjs"

    ok = subprocess.run(
        [node, str(script)],
        cwd=ROOT,
        check=False,
        capture_output=True,
        text=True,
    )
    assert ok.returncode == 0, ok.stderr
    assert "typeferry-ts/package-lock.json" in ok.stdout
    assert "template/package-lock.json" in ok.stdout

    fake_ts = tmp_path / "typeferry-ts"
    fake_ts.mkdir()
    (fake_ts / "package-lock.json").write_text(
        json.dumps(
            {
                "packages": {
                    "": {"name": "typeferry"},
                    "node_modules/esbuild": {"hasInstallScript": True},
                    "node_modules/rogue-pkg": {"hasInstallScript": True},
                }
            }
        ),
        encoding="utf-8",
    )

    bad = subprocess.run(
        [node, str(script), "typeferry-ts"],
        cwd=ROOT,
        env={**os.environ, "TYPEFERRY_REPO_ROOT": str(tmp_path)},
        check=False,
        capture_output=True,
        text=True,
    )
    assert bad.returncode == 1
    assert "node_modules/rogue-pkg" in bad.stderr


def test_install_script_guard_scans_installed_node_modules_and_precedes_npm_ci(
    tmp_path: Path,
) -> None:
    node = subprocess.run(
        ["mise", "exec", "--", "node", "-p", "process.execPath"],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    script = ROOT / "scripts" / "verify-install-scripts.mjs"

    fake_ts = tmp_path / "typeferry-ts"
    rogue_dir = fake_ts / "node_modules" / "rogue-pkg"
    rogue_dir.mkdir(parents=True)
    (fake_ts / "package-lock.json").write_text(
        json.dumps({"packages": {"": {"name": "typeferry"}}}),
        encoding="utf-8",
    )
    (rogue_dir / "package.json").write_text(
        json.dumps({"name": "rogue-pkg", "scripts": {"postinstall": "echo pwned"}}),
        encoding="utf-8",
    )

    bad = subprocess.run(
        [node, str(script), "typeferry-ts"],
        cwd=ROOT,
        env={**os.environ, "TYPEFERRY_REPO_ROOT": str(tmp_path)},
        check=False,
        capture_output=True,
        text=True,
    )
    assert bad.returncode == 1
    assert "node_modules/rogue-pkg" in bad.stderr

    for workflow_name in ("ci.yml", "release.yml"):
        text = (WORKFLOWS_DIR / workflow_name).read_text(encoding="utf-8")
        lines = text.splitlines()
        npm_ci_lines = [idx for idx, line in enumerate(lines) if "npm ci" in line]
        assert npm_ci_lines, f"expected npm ci in {workflow_name}"
        for npm_idx in npm_ci_lines:
            preceding = "\n".join(lines[max(0, npm_idx - 10) : npm_idx])
            assert "verify-install-scripts.mjs" in preceding, (
                f"{workflow_name} must run verify-install-scripts.mjs before npm ci at line {npm_idx + 1}"
            )


def test_install_script_guard_digest_pins_noop_fsevents_metadata(
    tmp_path: Path,
) -> None:
    node = subprocess.run(
        ["mise", "exec", "--", "node", "-p", "process.execPath"],
        cwd=ROOT,
        check=True,
        capture_output=True,
        text=True,
    ).stdout.strip()
    script = ROOT / "scripts" / "verify-install-scripts.mjs"

    pinned_fsevents = {
        "version": "2.3.3",
        "resolved": "https://registry.npmjs.org/fsevents/-/fsevents-2.3.3.tgz",
        "integrity": (
            "sha512-5xoDfX+fL7faATnagmWPpbFtwh/R77WmMMqqHGS65C3vvB0YHrgF+B1YmZ3441tMj5n63k0212XNoJwzlhffQw=="
        ),
        "hasInstallScript": True,
        "optional": True,
        "os": ["darwin"],
    }

    fake_template = tmp_path / "template"
    fake_template.mkdir()
    lockfile = fake_template / "package-lock.json"

    def run_guard() -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            [node, str(script), "template"],
            cwd=ROOT,
            env={**os.environ, "TYPEFERRY_REPO_ROOT": str(tmp_path)},
            check=False,
            capture_output=True,
            text=True,
        )

    # 1. Exact digest-pinned metadata passes lockfile verification.
    lockfile.write_text(
        json.dumps(
            {
                "packages": {
                    "": {"name": "typeferry-react-template"},
                    "node_modules/esbuild": {"hasInstallScript": True},
                    "node_modules/fsevents": pinned_fsevents,
                }
            }
        ),
        encoding="utf-8",
    )
    ok = run_guard()
    assert ok.returncode == 0, ok.stderr

    # 2. Mutating any pinned field fails pre-install verification.
    mutations = [
        {"version": "2.3.4"},
        {"resolved": "https://evil.example/fsevents-2.3.3.tgz"},
        {"integrity": "sha512-deadbeef"},
        {"optional": False},
        {"os": ["linux"]},
    ]
    for patch in mutations:
        lockfile.write_text(
            json.dumps(
                {
                    "packages": {
                        "": {"name": "typeferry-react-template"},
                        "node_modules/esbuild": {"hasInstallScript": True},
                        "node_modules/fsevents": {**pinned_fsevents, **patch},
                    }
                }
            ),
            encoding="utf-8",
        )
        bad = run_guard()
        assert bad.returncode == 1, f"expected failure for mutation {patch}"
        assert "node_modules/fsevents" in bad.stderr

    # 3. Real on-disk lifecycle scripts still fail even when lockfile metadata matches.
    lockfile.write_text(
        json.dumps(
            {
                "packages": {
                    "": {"name": "typeferry-react-template"},
                    "node_modules/esbuild": {"hasInstallScript": True},
                    "node_modules/fsevents": pinned_fsevents,
                }
            }
        ),
        encoding="utf-8",
    )
    fsevents_dir = fake_template / "node_modules" / "fsevents"
    fsevents_dir.mkdir(parents=True)
    (fsevents_dir / "package.json").write_text(
        json.dumps({"name": "fsevents", "scripts": {"postinstall": "echo pwned"}}),
        encoding="utf-8",
    )
    bad_disk = run_guard()
    assert bad_disk.returncode == 1
    assert "node_modules/fsevents" in bad_disk.stderr


