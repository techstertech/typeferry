import re
from pathlib import Path

import yaml


ROOT = Path(__file__).resolve().parents[1]
WORKFLOW = ROOT / ".github" / "workflows" / "ci.yml"
FORGEJO_WORKFLOW = ROOT / ".forgejo" / "workflows" / "ci.yml"


def load_workflow() -> dict[str, object]:
    with WORKFLOW.open(encoding="utf-8") as workflow_file:
        loaded = yaml.load(workflow_file, Loader=yaml.BaseLoader)

    assert isinstance(loaded, dict)
    return loaded


def test_workflow_is_github_native() -> None:
    assert WORKFLOW.is_file()
    assert not FORGEJO_WORKFLOW.exists()

    content = WORKFLOW.read_text(encoding="utf-8")
    assert "forgejo" not in content.casefold()
    assert "data.forgejo.org" not in content
    assert "${{ github.ref }}" in content
    assert re.search(r"actions/checkout@[0-9a-f]{40} # v6", content)
    assert re.search(r"actions/setup-node@[0-9a-f]{40} # v7", content)
    assert re.search(r"actions/cache@[0-9a-f]{40} # v5", content)


def test_workflow_preserves_ci_contract() -> None:
    workflow = load_workflow()
    assert workflow["permissions"] == {"contents": "read"}

    triggers = workflow["on"]
    assert isinstance(triggers, dict)
    push = triggers["push"]
    assert isinstance(push, dict)
    assert push["branches"] == ["main"]

    required_paths = {
        "typeferry-ts/**",
        "typeferry-go/**",
        "docs/conformance/**",
        "PROTOCOL.md",
        ".github/workflows/ci.yml",
        "scripts/verify-release-package.mjs",
    }
    for event in ("push", "pull_request"):
        trigger = triggers[event]
        assert isinstance(trigger, dict)
        paths = trigger["paths"]
        assert isinstance(paths, list)
        assert required_paths <= set(paths)

    jobs = workflow["jobs"]
    assert isinstance(jobs, dict)
    ci_job = jobs["ci-ts"]
    assert isinstance(ci_job, dict)
    assert ci_job["runs-on"] == "ubuntu-24.04"
    assert ci_job["timeout-minutes"] == "35"

    steps = ci_job["steps"]
    assert isinstance(steps, list)
    step_names = {
        step["name"]
        for step in steps
        if isinstance(step, dict) and "name" in step
    }
    assert {
        "Verify toolchain",
        "Security audit",
        "Lint",
        "TypeScript",
        "Unit tests",
        "Start integration services",
        "Integration tests",
        "Stop integration services",
        "Browser tests",
        "Build",
        "Verify release package",
    } <= step_names

    workflow_text = WORKFLOW.read_text(encoding="utf-8")
    assert "verify-release-package.mjs" in workflow_text
    assert "npm install --global" not in workflow_text
    assert "npm exec --" not in workflow_text
    assert "--require-hashes" in workflow_text

    conformance_job = jobs["ci-conformance"]
    assert isinstance(conformance_job, dict)
    strategy = conformance_job["strategy"]
    assert isinstance(strategy, dict)
    matrix = strategy["matrix"]
    assert isinstance(matrix, dict)
    assert matrix["target"] == ["ts", "py", "go"]
    assert "TYPEFERRY_CONFORMANCE_TARGET" in workflow_text
