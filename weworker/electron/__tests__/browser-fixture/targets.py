"""Only a synthetic localhost task is permitted by the Electron fixture."""

import asyncio
import json
import os
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch
from urllib.error import HTTPError
from urllib.request import ProxyHandler, build_opener

from webwright.environments.local_browser import LocalBrowserEnvironment
from webwright.server.browser import browser_match, browser_open, browser_target, browser_tabs
from webwright.server.adapter_v2 import _command_source
from webwright.run import tool_development
from webwright.run.local_cdp_replay import run_replay
from webwright.tool_runtime.toolkit_runtime import FileRuntimeStore, ManagedBrowser, ToolkitBrowserSession

URL = os.environ["WEBSITE_URL"]
ROOT = Path(os.environ["WEBSITE_TEST_DATA"])


def generate():
    """Use a deterministic model stub, the real generator and slot checker."""
    source = ROOT / "input.json"
    source.write_text(json.dumps({"tool": {"tool_id": "read_heading"}, "evidence": ["h1"]}), encoding="utf-8")

    async def response(_):
        return json.dumps({
            "code": 'async def read_heading(ctx):\n    return {"heading": await ctx.page.locator("h1").inner_text()}',
            "description": "Read the heading.",
            "parameters_schema": json.dumps({"type": "object", "properties": {}, "required": []}),
            "result_schema": json.dumps({"type": "object", "properties": {"heading": {"type": "string"}}}),
            "risk_notice": "",
        })

    model = SimpleNamespace(
        format_message=lambda **kwargs: kwargs,
        _build_structured_payload=lambda messages, **_: messages,
        _post_with_retries=response, _extract_text=lambda raw: raw,
    )
    with patch.object(tool_development, "get_model", return_value=model):
        return asyncio.run(tool_development.run_development({
            "input_path": str(source), "result_path": str(ROOT / "result.json"), "model": {},
        }))


async def check_isolation(context, target_id):
    control = await context.browser.new_browser_cdp_session()
    targets = await control.send("Target.getTargets")
    assert [item["targetId"] for item in targets["targetInfos"]] == [target_id]
    for method, body in [("Target.attachToTarget", {"targetId": "other", "flatten": True}),
                         ("Storage.getCookies", {}), ("Target.createTarget", {"url": "about:blank"})]:
        try:
            await control.send(method, body)
        except Exception as exc:
            assert "unavailable" in str(exc)
        else:
            raise AssertionError("Unscoped access")
    await control.detach()


def exploration():
    assert not browser_tabs()["tabs"]
    target = browser_open(url=URL)["target"]
    selected = target["target_id"]
    assert browser_match("", URL, ["127.0.0.1"])["target"]["target_id"] == selected
    assert browser_match("", URL, ["another.example.com"])["targets"] == []
    assert browser_target("", selected)["target_id"] == selected
    assert browser_target("", "unknown") is None
    current = LocalBrowserEnvironment(start_url=URL, browser_mode="local_cdp", output_dir=ROOT / "task")
    try:
        current.prepare(initial_target_id=selected)
        assert len(current._context.pages) == 1
        try:
            build_opener(ProxyHandler({})).open(current.config.local_cdp_url + "/json/list", timeout=1)
        except HTTPError as exc:
            assert exc.code == 403
        else:
            raise AssertionError("Target discovery did not require a lease")
        current._run(check_isolation(current._context, selected))
        assert current._run(current._page.locator("h1").inner_text()) == "Ready"
        result = current.execute({"python_code": 'await page.get_by_role("button").click(timeout=5000)\nawait page.evaluate("fetch(\'/api\').then(r=>r.json())")'})
        assert result["returncode"] == 0, result["exception_info"]
        assert result["observation"]["screenshot_path"]
        state = current.serialize()["environment"]["runtime_state"]
        assert state["target_id"] == selected
        (ROOT / "state.json").write_text(json.dumps(state), encoding="utf-8")
        with ManagedBrowser() as other:
            other.configure_target(URL, selected)
            try:
                other.acquire()
            except RuntimeError as exc:
                assert "HOST_BUSY" in str(exc)
            else:
                raise AssertionError("Duplicate lease")
    finally:
        current.close()
    evidence = json.loads((ROOT / "task/.server/api-evidence.json").read_text(encoding="utf-8"))
    assert any(row["responseEvidence"]["bodyKeys"] == ["label"] for row in evidence["entries"]), evidence
    worker = LocalBrowserEnvironment(
        start_url=URL, browser_mode="local_cdp", output_dir=ROOT / "resume", resume_existing_page=True,
    )
    try:
        worker.prepare(resume_target_id=selected, resume_browser_instance_id=state["browser_instance_id"])
        assert worker._run(worker._page.locator("h1").inner_text()) == "Clicked"
        assert worker.serialize()["environment"]["runtime_state"]["target_id"] == selected
        slot = generate()
        package = _command_source(toolkit_id="fixture", tool_id="read_heading",
                                  toolkit={"allowed_domains": ["127.0.0.1"]}, tool={"start_url": URL}, slot=slot)
        (ROOT / "generated.py").write_text(package, encoding="utf-8")
        verified = worker.execute({"python_code": slot["code"] + '\nfrom types import SimpleNamespace\nassert (await read_heading(SimpleNamespace(page=page)))["heading"] == "Clicked"'})
        assert verified["returncode"] == 0, verified["exception_info"]
    finally:
        worker.close()
    replay = ROOT / "replay"
    assert run_replay({
        "start_url": URL, "target_id": selected, "new_tab": False,
        "task_output_dir": str(ROOT / "task"), "replay_output_dir": str(replay),
    }) == 0
    assert json.loads((replay / "runtime.json").read_text(encoding="utf-8"))["target_id"] == selected
    print(json.dumps({"exploration": True, "resume": True, "replay": True, "exclusive": True,
                      "model": "fixture", "generatedAndValidated": True, "scoped": True, "apiEvidence": True}))


def stale():
    state = json.loads((ROOT / "state.json").read_text(encoding="utf-8"))
    with ManagedBrowser() as control:
        control.configure_target(URL, state["target_id"], state["browser_instance_id"])
        try:
            control.acquire()
        except RuntimeError as exc:
            assert "HOST_TARGET_EXPIRED" in str(exc)
        else:
            raise AssertionError("Expired target remained available")
    print(json.dumps({"oldReferenceDenied": True}))


async def toolkit():
    store = FileRuntimeStore(ROOT / "runtime.json")
    for step in range(2):
        instance = ToolkitBrowserSession(runtime_store=store, allowed_domains=["127.0.0.1"])
        try:
            context = await instance.open({"start_url": URL})
            assert len(context.browser_context.pages) == 1
            if not step:
                assert await context.page.locator("h1").inner_text() == "Ready"
                await context.page.get_by_role("button").click(timeout=5000)
                original = store.read()["target_id"]
            else:
                assert await context.page.locator("h1").inner_text() == "Clicked"
                assert store.read()["target_id"] == original
        finally:
            await instance.close()
    print(json.dumps({"toolkit": True, "reused": True}))


if os.environ["WEBSITE_STAGE"] == "exploration":
    exploration()
elif os.environ["WEBSITE_STAGE"] == "stale":
    stale()
else:
    asyncio.run(toolkit())
