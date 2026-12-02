"""Anthropic (Claude) Messages API model backend."""

from __future__ import annotations

import asyncio
import json
import random
from typing import Any, Literal
from urllib.parse import urlparse
from webwright.models.thinking import apply_thinking

from webwright.models.base import (
    BaseModel,
    BaseModelConfig,
    OptStr,
    _safe_int,
)

# Anthropic-specific retry limits (independent of OpenAI defaults). The Claude
# Opus org-level ITPM cap can saturate for minutes at high concurrency, so we
# allow many more retries and longer backoffs.
MAX_RATE_LIMIT_RETRIES = 50
MAX_TRANSIENT_GATEWAY_RETRIES = 20
RATE_LIMIT_BACKOFF_MIN_SECONDS = 30.0
RATE_LIMIT_BACKOFF_MAX_SECONDS = 60.0
TRANSIENT_BACKOFF_BASE_SECONDS = 1.5
TRANSIENT_BACKOFF_CAP_SECONDS = 60.0


def _retry_after_seconds(exc: BaseException) -> float | None:
    response = getattr(exc, "response", None)
    if response is None:
        return None
    header = response.headers.get("retry-after") if getattr(response, "headers", None) else None
    if not header:
        return None
    try:
        return max(0.0, float(header))
    except (TypeError, ValueError):
        return None


def _image_source_from_url(image_url: str) -> dict[str, Any]:
    if image_url.startswith("data:"):
        header, _, encoded = image_url.partition(",")
        media_type = header.split(";")[0].removeprefix("data:") or "image/png"
        return {"type": "base64", "media_type": media_type, "data": encoded}
    return {"type": "url", "url": image_url}


def _serialize_anthropic_content_part(part: dict[str, Any]) -> dict[str, Any]:
    if part.get("type") == "input_image":
        return {"type": "image", "source": _image_source_from_url(part.get("image_url", ""))}
    return {"type": "text", "text": part.get("text", "")}


def _serialize_anthropic_messages(
    messages: list[dict[str, Any]],
    *,
    tool_name: str | None = None,
) -> tuple[str | None, list[dict[str, Any]]]:
    system_chunks: list[str] = []
    turns: list[dict[str, Any]] = []
    for message in messages:
        role = message["role"]
        if role == "exit":
            continue
        content = message.get("content", "")
        if role == "system":
            if isinstance(content, str):
                if content:
                    system_chunks.append(content)
            else:
                for part in content:
                    if isinstance(part, dict) and part.get("type") != "input_image":
                        text = part.get("text", "")
                        if text:
                            system_chunks.append(text)
            continue
        turns.append(message)

    serialized: list[dict[str, Any]] = []
    pending_tool_use_id: str | None = None
    tool_seq = 0
    for idx, message in enumerate(turns):
        role = message["role"]
        content = message.get("content", "")
        if role == "assistant":
            raw_response = (message.get("extra") or {}).get("raw_response")
            next_is_user = idx + 1 < len(turns) and turns[idx + 1]["role"] == "user"
            if tool_name and isinstance(raw_response, dict) and next_is_user:
                tool_seq += 1
                call_id = f"toolu_step_{tool_seq}"
                serialized.append(
                    {
                        "role": "assistant",
                        "content": [
                            {
                                "type": "tool_use",
                                "id": call_id,
                                "name": tool_name,
                                "input": raw_response,
                            }
                        ],
                    }
                )
                pending_tool_use_id = call_id
                continue
            if isinstance(raw_response, dict):
                serialized.append(
                    {"role": "assistant", "content": json.dumps(raw_response, ensure_ascii=False)}
                )
                continue

        if role == "user" and pending_tool_use_id is not None:
            tool_result_block: dict[str, Any] = {
                "type": "tool_result",
                "tool_use_id": pending_tool_use_id,
                "content": "Recorded.",
            }
            pending_tool_use_id = None
            if isinstance(content, str):
                blocks = [tool_result_block]
                if content:
                    blocks.append({"type": "text", "text": content})
                serialized.append({"role": "user", "content": blocks})
            else:
                parts = [_serialize_anthropic_content_part(p) for p in content if isinstance(p, dict)]
                serialized.append({"role": "user", "content": [tool_result_block, *parts]})
            continue

        if isinstance(content, str):
            serialized.append({"role": role, "content": content})
            continue
        parts = [_serialize_anthropic_content_part(p) for p in content if isinstance(p, dict)]
        if parts and all(p.get("type") == "text" for p in parts):
            serialized.append({"role": role, "content": "\n".join(p["text"] for p in parts)})
        else:
            serialized.append({"role": role, "content": parts})

    system_prompt = "\n\n".join(system_chunks) if system_chunks else None
    return system_prompt, serialized


def _extract_anthropic_text(payload: dict[str, Any]) -> str:
    for block in payload.get("content") or []:
        if isinstance(block, dict) and block.get("type") == "tool_use":
            tool_input = block.get("input")
            if isinstance(tool_input, dict):
                return json.dumps(tool_input, ensure_ascii=False)
    texts: list[str] = []
    for block in payload.get("content") or []:
        if isinstance(block, dict) and block.get("type") == "text":
            text = block.get("text", "")
            if text:
                texts.append(text)
    return "\n".join(texts)


def _usage_from_anthropic_payload(payload: dict[str, Any]) -> dict[str, int]:
    usage = payload.get("usage") or {}
    input_tokens = _safe_int(usage.get("input_tokens"))
    output_tokens = _safe_int(usage.get("output_tokens"))
    cached_input_tokens = _safe_int(usage.get("cache_read_input_tokens"))
    # Anthropic reports uncached input separately from cache reads and writes.
    input_tokens += cached_input_tokens + _safe_int(usage.get("cache_creation_input_tokens"))
    return {
        "input_tokens": input_tokens,
        "output_tokens": output_tokens,
        "total_tokens": input_tokens + output_tokens,
        "cached_input_tokens": cached_input_tokens,
        "reasoning_output_tokens": 0,
    }


def _metrics_input_from_anthropic(
    system_prompt: str | None, anthropic_messages: list[dict[str, Any]]
) -> list[dict[str, Any]]:
    items: list[dict[str, Any]] = []
    if system_prompt:
        items.append({"content": [{"type": "input_text", "text": system_prompt}]})
    for msg in anthropic_messages:
        content = msg.get("content", "")
        if isinstance(content, str):
            items.append({"content": [{"type": "input_text", "text": content}]})
            continue
        parts: list[dict[str, Any]] = []
        for part in content:
            if not isinstance(part, dict):
                continue
            if part.get("type") == "text":
                parts.append({"type": "input_text", "text": part.get("text", "")})
            elif part.get("type") == "tool_use":
                parts.append({"type": "input_text", "text": json.dumps(part.get("input", {}), ensure_ascii=False)})
            elif part.get("type") == "tool_result":
                parts.append({"type": "input_text", "text": str(part.get("content", "") or "")})
            elif part.get("type") == "image":
                parts.append({"type": "input_image"})
        items.append({"content": parts})
    return items


def _is_local_relay_endpoint(url: str) -> bool:
    try:
        parsed = urlparse(url)
    except ValueError:
        return False
    return (
        parsed.scheme == "http"
        and parsed.hostname == "127.0.0.1"
        and parsed.path.startswith("/internal/webwright/llm-relay/")
    )


def _strip_thinking_from_payload(payload: dict[str, Any]) -> dict[str, Any]:
    payload.pop("thinking", None)
    output_config = payload.get("output_config")
    if isinstance(output_config, dict):
        output_config.pop("effort", None)
        if not output_config:
            payload.pop("output_config", None)
    return payload


class AnthropicModelConfig(BaseModelConfig):
    model_name: OptStr = "claude-opus-4-7"
    anthropic_api_key: OptStr = ""
    anthropic_endpoint: OptStr = "https://api.anthropic.com/v1/messages"
    anthropic_version: OptStr = "2023-06-01"
    anthropic_auth_type: Literal["api_key", "auth_token"] = "api_key"
    structured_output: Literal["anthropic_tool", "anthropic_json_prompt", "anthropic_json_schema"] = "anthropic_tool"
    max_output_tokens: int = 40000


class AnthropicModel(BaseModel):
    _API_KEY_FIELD = "anthropic_api_key"
    _ENV_VAR = "ANTHROPIC_API_KEY"
    _LOG_SOURCE = "anthropic"
    _MAX_RATE_LIMIT_RETRIES = MAX_RATE_LIMIT_RETRIES
    _MAX_TRANSIENT_RETRIES = MAX_TRANSIENT_GATEWAY_RETRIES
    _DEFAULT_CONFIG_CLASS = AnthropicModelConfig

    def _request_headers(self) -> dict[str, str]:
        return {
            "Content-Type": "application/json",
            **({"Authorization": f"Bearer {self.config.anthropic_api_key}"}
               if self.config.anthropic_auth_type == "auth_token"
               else {"x-api-key": self.config.anthropic_api_key}),
            "anthropic-version": self.config.anthropic_version,
        }

    def _json_mode_headers(self) -> dict[str, str]:
        if self.config.structured_output == "anthropic_json_prompt" and _is_local_relay_endpoint(self._post_url()):
            return {"X-WeWorker-Json-Mode": "object"}
        return {}

    def _post_url(self) -> str:
        return self.config.anthropic_endpoint

    async def _rate_limit_backoff(self, attempt: int, exc: BaseException) -> None:
        delay = random.uniform(RATE_LIMIT_BACKOFF_MIN_SECONDS, RATE_LIMIT_BACKOFF_MAX_SECONDS)
        retry_after = _retry_after_seconds(exc)
        if retry_after is not None and retry_after > delay:
            delay = min(retry_after, RATE_LIMIT_BACKOFF_MAX_SECONDS * 2)
        await asyncio.sleep(delay)

    async def _transient_backoff(self, attempt: int, exc: BaseException) -> None:
        await asyncio.sleep(
            min(TRANSIENT_BACKOFF_BASE_SECONDS * (2 ** attempt), TRANSIENT_BACKOFF_CAP_SECONDS)
        )

    def _build_payload(self, messages: list[dict[str, Any]]) -> dict[str, Any]:
        return self._build_structured_payload(
            messages,
            schema=self._response_schema(),
            schema_name="playwright_step",
        )

    def _build_repair_payload(
        self,
        messages: list[dict[str, Any]],
        *,
        raw_text: str,
        error: str,
    ) -> dict[str, Any]:
        payload = self._build_payload(messages)
        if not raw_text.strip() or "max_tokens" in error or "length" in error:
            _strip_thinking_from_payload(payload)
        return payload

    def _build_text_payload(self, messages: list[dict[str, Any]]) -> dict[str, Any]:
        system_prompt, anth_messages = _serialize_anthropic_messages(messages)
        payload: dict[str, Any] = {
            "model": self.config.model_name,
            "messages": anth_messages,
            "max_tokens": self.config.max_output_tokens,
            "stream": False,
        }
        if system_prompt:
            payload["system"] = system_prompt
        return apply_thinking(payload, effort=self.config.thinking_effort, model=self.config.model_name, protocol="anthropic")

    def _build_structured_payload(
        self,
        messages: list[dict[str, Any]],
        *,
        schema: dict[str, Any],
        schema_name: str,
    ) -> dict[str, Any]:
        use_tool = self.config.structured_output == "anthropic_tool"
        system_prompt, anth_messages = _serialize_anthropic_messages(
            messages,
            tool_name=schema_name if use_tool else None,
        )
        payload: dict[str, Any] = {
            "model": self.config.model_name,
            "messages": anth_messages,
            "max_tokens": self.config.max_output_tokens,
            "stream": False,
        }
        if use_tool:
            tool_hint = f'Call the "{schema_name}" tool to submit your structured response.'
            system_prompt = f"{system_prompt}\n\n{tool_hint}" if system_prompt else tool_hint
            payload["tools"] = [
                {
                    "name": schema_name,
                    "description": "Submit the structured response for this step.",
                    "input_schema": schema,
                }
            ]
            payload["tool_choice"] = {"type": "auto"}
        elif self.config.structured_output == "anthropic_json_schema":
            payload["output_config"] = {
                "format": {"type": "json_schema", "schema": schema}
            }
        if system_prompt:
            payload["system"] = system_prompt
        return apply_thinking(payload, effort=self.config.thinking_effort, model=self.config.model_name, protocol="anthropic")

    def _build_structured_repair_payload(
        self,
        messages: list[dict[str, Any]],
        *,
        schema: dict[str, Any],
        schema_name: str,
        raw_text: str,
        error: str,
    ) -> dict[str, Any]:
        payload = self._build_structured_payload(
            messages,
            schema=schema,
            schema_name=schema_name,
        )
        if not raw_text.strip() or "max_tokens" in error or "length" in error:
            _strip_thinking_from_payload(payload)
        return payload

    def _request_metrics_input(self, payload: dict[str, Any]) -> list[dict[str, Any]]:
        return _metrics_input_from_anthropic(payload.get("system"), payload.get("messages") or [])

    def _extract_text(self, payload: dict[str, Any]) -> str:
        return _extract_anthropic_text(payload)

    def _usage_metrics_from_payload(self, payload: dict[str, Any]) -> dict[str, int]:
        return _usage_from_anthropic_payload(payload)

    def _response_diagnostics(self, payload: dict[str, Any]) -> dict[str, Any]:
        content = payload.get("content")
        blocks = content if isinstance(content, list) else []
        usage = payload.get("usage")
        usage = usage if isinstance(usage, dict) else {}
        text_chars = sum(
            len(str(block.get("text", "") or ""))
            for block in blocks
            if isinstance(block, dict) and block.get("type") == "text"
        )
        tool_use_blocks = [
            block for block in blocks
            if isinstance(block, dict) and block.get("type") == "tool_use"
        ]
        tool_chars = sum(
            len(json.dumps(block.get("input", {}), ensure_ascii=False))
            if isinstance(block.get("input"), dict)
            else 0
            for block in tool_use_blocks
        )
        return {
            "finish_reason": str(payload.get("stop_reason") or ""),
            "content_chars": text_chars + tool_chars,
            "tool_calls": len(tool_use_blocks),
            "reasoning_chars": sum(
                len(str(block.get("thinking", "") or ""))
                for block in blocks
                if isinstance(block, dict) and block.get("type") == "thinking"
            ),
            "prompt_tokens": _safe_int(usage.get("input_tokens")),
            "completion_tokens": _safe_int(usage.get("output_tokens")),
            "reasoning_tokens": 0,
        }
