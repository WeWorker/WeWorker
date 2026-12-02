from __future__ import annotations

import asyncio
import base64
import json
from functools import partial

import httpx
import pytest

from webwright.models.anthropic_model import AnthropicModel
from webwright.models.openai_chat_model import OpenAIChatModel
from webwright.server.weworker_model_config import ManagedModelConfig, ManagedModelConfigError, load_managed_model_config


class FakeResponse:
    def __init__(self, payload: dict):
        self.payload = payload

    def __enter__(self):
        return self

    def __exit__(self, *_args):
        return None

    def read(self) -> bytes:
        return json.dumps(self.payload).encode()


def test_session_model_reference_uses_fixed_host_endpoint_without_credentials():
    selection = {"provider": "example-config", "model": "example-model", "thinking_effort": "high"}
    def opener(request, timeout):
        assert request.full_url == "http://127.0.0.1:8765/internal/webwright/model-config"
        value = request.get_header("X-weworker-model-selection")
        assert json.loads(base64.urlsafe_b64decode(value + "=" * (-len(value) % 4))) == selection
        return FakeResponse(payload())
    env = {"WEWORKER_MODEL_CONFIG_URL": "http://127.0.0.1:8765/internal/webwright/model-config", "WEWORKER_MODEL_CONFIG_TOKEN": "placeholder-token"}
    load_managed_model_config(env, opener=opener, selection=selection)
    with pytest.raises(ValueError):
        load_managed_model_config(env, opener=opener, selection={**selection, "api_key": "placeholder-key"})


def test_full_url_snapshot_preserves_custom_path_slash_and_query() -> None:
    data = {**payload(), "provider_id": "custom", "model_class": "openai_chat", "base_url": "https://example.test/custom/infer/?v=1&route=a%2Fb", "base_url_is_full": True}
    config = ManagedModelConfig.from_payload(data)
    assert config.request_endpoint == data["base_url"]
    model = OpenAIChatModel(model_name=config.model, openai_chat_api_key="test", openai_chat_endpoint=config.request_endpoint)
    assert model._post_url() == data["base_url"]
    with pytest.raises(ManagedModelConfigError):
        ManagedModelConfig.from_payload({**data, "base_url_is_full": False})
    with pytest.raises(ManagedModelConfigError):
        ManagedModelConfig.from_payload({**data, "base_url_is_full": "true"})


def test_old_snapshot_defaults_to_base_url_suffix() -> None:
    config = ManagedModelConfig.from_payload(payload())
    assert config.base_url_is_full is False
    assert config.request_endpoint == "https://example.test/v1/chat/completions"
    assert config.compaction_ratio == 80
    assert config.compaction_max_attempts == 3
    assert config.context_limit == 1_000_000


def test_managed_thinking_preference_defaults_off_and_validates_input() -> None:
    assert ManagedModelConfig.from_payload(payload()).thinking_effort == "off"
    assert ManagedModelConfig.from_payload({**payload(), "thinking_effort": "high"}).thinking_effort == "high"
    with pytest.raises(ManagedModelConfigError):
        ManagedModelConfig.from_payload({**payload(), "thinking_effort": "invalid"})


def test_snapshot_passes_context_limit_and_compaction_ratio() -> None:
    config = ManagedModelConfig.from_payload({**payload(), "compaction_ratio": 65, "context_limit": 128000})
    assert config.compaction_ratio == 65
    assert config.context_limit == 128000
    assert ManagedModelConfig.from_payload({**payload(), "compaction_max_attempts": 5}).compaction_max_attempts == 5
    for invalid in [0, 11, True, "3", 1.5]:
        with pytest.raises(ManagedModelConfigError):
            ManagedModelConfig.from_payload({**payload(), "compaction_max_attempts": invalid})
    for invalid in [0, 100, True, "80", 80.5]:
        with pytest.raises(ManagedModelConfigError):
            ManagedModelConfig.from_payload({**payload(), "compaction_ratio": invalid})


def payload(protocol: str = "openai_chat_completions") -> dict:
    return {
        "provider_id": "glm",
        "protocol": protocol,
        "model_class": "zhipu",
        "base_url": "https://example.test/v1",
        "model": "test-model",
        "api_key": "secret",
        "structured_output": "openai_json_object",
    }


def test_load_managed_model_config_uses_fixed_loopback_and_bearer() -> None:
    captured = {}

    def opener(request, timeout):
        captured["url"] = request.full_url
        captured["authorization"] = request.get_header("Authorization")
        captured["timeout"] = timeout
        return FakeResponse(payload())

    config = load_managed_model_config(
        {
            "WEWORKER_MODEL_CONFIG_URL": "http://127.0.0.1:8765/internal/webwright/model-config",
            "WEWORKER_MODEL_CONFIG_TOKEN": "launch-token",
        },
        opener=opener,
    )

    assert config.model == "test-model"
    assert captured == {
        "url": "http://127.0.0.1:8765/internal/webwright/model-config",
        "authorization": "Bearer launch-token",
        "timeout": 10,
    }


def test_load_managed_model_config_rejects_incompatible_model_class() -> None:
    bad_payload = payload("anthropic_messages")
    bad_payload["structured_output"] = "anthropic_json_schema"

    with pytest.raises(ManagedModelConfigError, match="incompatible model class"):
        load_managed_model_config(
            {
                "WEWORKER_MODEL_CONFIG_URL": "http://127.0.0.1:8765/internal/webwright/model-config",
                "WEWORKER_MODEL_CONFIG_TOKEN": "launch-token",
            },
            opener=lambda *_args, **_kwargs: FakeResponse(bad_payload),
        )


def test_load_managed_model_config_accepts_http_model_base_url() -> None:
    http_payload = payload()
    http_payload["base_url"] = "http://gateway.example/v1"

    config = load_managed_model_config(
        {
            "WEWORKER_MODEL_CONFIG_URL": "http://127.0.0.1:8765/internal/webwright/model-config",
            "WEWORKER_MODEL_CONFIG_TOKEN": "launch-token",
        },
        opener=lambda *_args, **_kwargs: FakeResponse(http_payload),
    )

    assert config.base_url == "http://gateway.example/v1"


def test_load_managed_model_config_rejects_non_fixed_url() -> None:
    with pytest.raises(ManagedModelConfigError, match="unavailable"):
        load_managed_model_config(
            {"WEWORKER_MODEL_CONFIG_URL": "http://localhost:8765/internal/webwright/model-config", "WEWORKER_MODEL_CONFIG_TOKEN": "x"}
        )


def test_model_snapshot_accepts_host_selected_loopback_port():
    config = load_managed_model_config({
        "WEWORKER_MODEL_CONFIG_URL": "http://127.0.0.1:48765/internal/webwright/model-config",
        "WEWORKER_MODEL_CONFIG_TOKEN": "fixture-launch-token",
    }, opener=lambda *_args, **_kwargs: FakeResponse(payload()))
    assert config.model == "test-model"


@pytest.mark.parametrize("url", [
    "https://127.0.0.1:48765/internal/webwright/model-config",
    "http://example.com:48765/internal/webwright/model-config",
    "http://127.0.0.1:48765/other", "http://127.0.0.1:48765/internal/webwright/model-config?x=1",
    "http://user@127.0.0.1:48765/internal/webwright/model-config",
    "http://127.0.0.1:65536/internal/webwright/model-config",
])
def test_model_snapshot_rejects_non_host_endpoints(url):
    with pytest.raises(ManagedModelConfigError, match="unavailable"):
        load_managed_model_config({"WEWORKER_MODEL_CONFIG_URL": url, "WEWORKER_MODEL_CONFIG_TOKEN": "fixture-token"})


def test_managed_openai_chat_sends_structured_request(monkeypatch) -> None:
    config = ManagedModelConfig.from_payload(payload())
    requests = []

    def respond(request: httpx.Request) -> httpx.Response:
        requests.append(request)
        return httpx.Response(200, json={"choices": [{"message": {"content": json.dumps({
            "thought": "Checked the page", "bash_command": "", "done": True, "final_response": "Example result",
        })}}]})

    client = partial(httpx.AsyncClient, transport=httpx.MockTransport(respond))
    monkeypatch.setattr(httpx, "AsyncClient", client)
    model = OpenAIChatModel(model_name=config.model, openai_chat_api_key=config.api_key,
                            openai_chat_endpoint=config.request_endpoint)
    result = asyncio.run(model._query_async([{"role": "user", "content": "Summarize the page"}]))

    assert len(requests) == 1
    request = requests[0]
    assert request.method == "POST"
    assert str(request.url) == "https://example.test/v1/chat/completions"
    assert request.headers["authorization"] == f"Bearer {config.api_key}"
    assert "x-api-key" not in request.headers
    body = json.loads(request.content)
    assert body["model"] == config.model
    assert body["response_format"] == {"type": "json_object"}
    assert result["extra"]["final_response"] == "Example result"


def test_openai_chat_payload_uses_json_object() -> None:
    model = OpenAIChatModel(
        model_name="test-model",
        openai_chat_api_key="secret",
        openai_chat_endpoint="https://example.test/chat/completions",
    )
    request = model._build_payload([{"role": "user", "content": "json please"}])
    assert request["response_format"] == {"type": "json_object"}
    assert model._build_text_payload([{"role": "user", "content": "hello"}]).get("response_format") is None


def test_deepseek_empty_structured_repair_disables_thinking() -> None:
    model = OpenAIChatModel(
        provider_id="deepseek",
        model_name="deepseek-v4-flash",
        openai_chat_api_key="secret",
        openai_chat_endpoint="https://api.deepseek.com/chat/completions",
    )

    request = model._build_structured_repair_payload(
        [{"role": "user", "content": "Return JSON."}],
        schema={"type": "object"},
        schema_name="developer_slot",
        raw_text="",
        error="Empty content",
    )

    assert request["response_format"] == {"type": "json_object"}
    assert request["thinking"] == {"type": "disabled"}


def test_deepseek_nonempty_structured_repair_keeps_default_thinking() -> None:
    model = OpenAIChatModel(
        provider_id="deepseek",
        model_name="deepseek-v4-flash",
        openai_chat_api_key="secret",
        openai_chat_endpoint="https://api.deepseek.com/chat/completions",
    )

    request = model._build_structured_repair_payload(
        [],
        schema={"type": "object"},
        schema_name="developer_slot",
        raw_text="not json",
        error="Invalid JSON",
    )

    assert "thinking" not in request


def test_custom_empty_structured_repair_does_not_send_provider_specific_thinking() -> None:
    model = OpenAIChatModel(
        provider_id="custom",
        model_name="custom-model",
        openai_chat_api_key="secret",
        openai_chat_endpoint="https://example.test/chat/completions",
    )

    request = model._build_structured_repair_payload(
        [],
        schema={"type": "object"},
        schema_name="developer_slot",
        raw_text="",
        error="Empty content",
    )

    assert "thinking" not in request


def test_anthropic_payload_defaults_to_prompt_json_mode_without_output_config() -> None:
    model = AnthropicModel(anthropic_api_key="secret", model_name="claude-test")
    request = model._build_payload([{"role": "user", "content": "next"}])
    assert request["stream"] is False
    assert "output_config" not in request
    assert "thinking" not in request
    assert model._json_mode_headers() == {}
    assert "output_config" not in model._build_text_payload([{"role": "user", "content": "hello"}])


def test_anthropic_payload_supports_explicit_json_schema_mode() -> None:
    model = AnthropicModel(
        anthropic_api_key="secret",
        model_name="claude-test",
        structured_output="anthropic_json_schema",
    )
    request = model._build_payload([{"role": "user", "content": "next"}])
    assert request["stream"] is False
    assert request["output_config"]["format"]["type"] == "json_schema"
    assert request["output_config"]["format"]["schema"]["additionalProperties"] is False
    assert "output_config" not in model._build_text_payload([{"role": "user", "content": "hello"}])


def test_anthropic_local_relay_adds_json_mode_header_and_empty_repair_disables_thinking() -> None:
    tool_model = AnthropicModel(
        anthropic_api_key="secret",
        model_name="claude-sonnet-4-6",
        anthropic_endpoint="http://127.0.0.1:8765/internal/webwright/llm-relay/route-1/v1/messages",
        thinking_effort="high",
    )
    assert tool_model._json_mode_headers() == {}

    prompt_model = AnthropicModel(
        anthropic_api_key="secret",
        model_name="claude-sonnet-4-6",
        anthropic_endpoint="http://127.0.0.1:8765/internal/webwright/llm-relay/route-1/v1/messages",
        thinking_effort="high",
        structured_output="anthropic_json_prompt",
    )
    assert prompt_model._json_mode_headers() == {"X-WeWorker-Json-Mode": "object"}
    initial = prompt_model._build_payload([{"role": "user", "content": "next"}])
    assert initial["thinking"] == {"type": "adaptive"}
    assert initial["output_config"] == {"effort": "high"}
    repaired = prompt_model._build_repair_payload(
        [{"role": "user", "content": "next"}],
        raw_text="",
        error="Unable to parse JSON output (truncated by max_tokens)",
    )
    assert "thinking" not in repaired
    assert "output_config" not in repaired


def test_anthropic_tool_mode_builds_single_tool_and_pairs_history(monkeypatch, tmp_path) -> None:
    model = AnthropicModel(
        anthropic_api_key="secret",
        model_name="example-anthropic-model",
        action_field="python_code",
        process_log_path=tmp_path / "process.log",
    )
    assert model.config.structured_output == "anthropic_tool"
    history = [
        {"role": "system", "content": "Drive the browser."},
        {"role": "user", "content": "Open billing"},
        {
            "role": "assistant",
            "content": "Clicking billing tab",
            "extra": {
                "raw_response": {
                    "thought": 'Check "billing" tab',
                    "python_code": "await page.click('a')",
                    "done": False,
                    "final_response": "",
                    "user_intervention": None,
                }
            },
        },
        {
            "role": "user",
            "content": [
                {"type": "input_text", "text": "Observation: loaded"},
                {"type": "input_image", "image_url": "data:image/png;base64,AAAA"},
            ],
        },
    ]
    payload = model._build_payload(history)
    assert payload["stream"] is False
    assert "output_config" not in payload
    assert payload["tool_choice"] == {"type": "auto"}
    assert [t["name"] for t in payload["tools"]] == ["playwright_step"]
    assert 'Call the "playwright_step" tool' in payload["system"]
    assert payload["messages"][1] == {
        "role": "assistant",
        "content": [
            {
                "type": "tool_use",
                "id": "toolu_step_1",
                "name": "playwright_step",
                "input": history[2]["extra"]["raw_response"],
            }
        ],
    }
    assert payload["messages"][2]["role"] == "user"
    assert payload["messages"][2]["content"][0] == {
        "type": "tool_result",
        "tool_use_id": "toolu_step_1",
        "content": "Recorded.",
    }
    assert payload["messages"][2]["content"][1] == {"type": "text", "text": "Observation: loaded"}
    assert payload["messages"][2]["content"][2]["type"] == "image"

    text_payload = model._build_text_payload(history)
    assert "tools" not in text_payload
    assert "tool_choice" not in text_payload
    assert 'Call the "playwright_step" tool' not in text_payload.get("system", "")

    # Tool-use response decodes cleanly even with unescaped quotes in strings.
    tool_response = {
        "stop_reason": "tool_use",
        "content": [
            {
                "type": "tool_use",
                "id": "toolu_resp_1",
                "name": "playwright_step",
                "input": {
                    "thought": 'Page shows "no active plan"',
                    "python_code": "print('ok')",
                    "done": False,
                    "final_response": "",
                    "user_intervention": None,
                },
            }
        ],
        "usage": {"input_tokens": 10, "output_tokens": 20},
    }
    calls: list[dict] = []

    async def fake_post(p):
        calls.append(p)
        return tool_response

    monkeypatch.setattr(model, "_post_with_retries", fake_post)
    result = model.query(history)
    assert result["extra"]["raw_response"]["thought"] == 'Page shows "no active plan"'
    assert result["extra"]["actions"][0]["python_code"] == "print('ok')"
    assert model._response_diagnostics(tool_response)["tool_calls"] == 1
    assert model._response_diagnostics(tool_response)["content_chars"] > 0


def test_json_parse_failed_log_is_sanitized(monkeypatch, tmp_path) -> None:
    log_path = tmp_path / "process.log"
    model = AnthropicModel(
        anthropic_api_key="secret",
        model_name="example-model",
        action_field="python_code",
        process_log_path=log_path,
    )
    responses = iter([
        {
            "stop_reason": "end_turn",
            "content": [{"type": "text", "text": "PRIVATE_SENSITIVE_PROSE_NOT_JSON"}],
            "usage": {"input_tokens": 10, "output_tokens": 5},
        },
        {
            "stop_reason": "tool_use",
            "content": [{
                "type": "tool_use",
                "id": "toolu_fix",
                "name": "playwright_step",
                "input": {
                    "thought": "fixed",
                    "python_code": "print(1)",
                    "done": False,
                    "final_response": "",
                    "user_intervention": None,
                },
            }],
            "usage": {"input_tokens": 12, "output_tokens": 10},
        },
    ])

    async def fake_post(_p):
        return next(responses)

    monkeypatch.setattr(model, "_post_with_retries", fake_post)
    result = model.query([{"role": "user", "content": "start"}])
    assert result["extra"]["raw_response"]["thought"] == "fixed"
    log_text = log_path.read_text(encoding="utf-8")
    assert "json_parse_failed" in log_text
    assert "content_chars=32" in log_text
    assert "PRIVATE_SENSITIVE_PROSE_NOT_JSON" not in log_text


def test_managed_model_config_accepts_anthropic_tool_and_json_prompt() -> None:
    for mode in ("anthropic_tool", "anthropic_json_prompt"):
        config = ManagedModelConfig.from_payload({
            "provider_id": "custom",
            "protocol": "anthropic_messages",
            "model_class": "anthropic",
            "base_url": "https://example.test",
            "model": "example-model",
            "api_key": "secret",
            "structured_output": mode,
            "auth_type": "auth_token",
        })
        assert config.protocol == "anthropic_messages"
        assert config.structured_output == mode
        assert config.request_endpoint == "https://example.test/v1/messages"


def test_anthropic_developer_payload_uses_supplied_json_schema_when_configured() -> None:
    model = AnthropicModel(
        anthropic_api_key="secret",
        model_name="claude-test",
        structured_output="anthropic_json_schema",
    )
    schema = {
        "type": "object",
        "properties": {"code": {"type": "string"}},
        "required": ["code"],
    }

    request = model._build_structured_payload(
        [{"role": "user", "content": "Build it."}],
        schema=schema,
        schema_name="developer_slot",
    )

    assert request["stream"] is False
    assert request["output_config"]["format"] == {
        "type": "json_schema",
        "schema": schema,
    }
