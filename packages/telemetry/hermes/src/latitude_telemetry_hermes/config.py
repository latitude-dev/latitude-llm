"""latitude — Hermes plugin that streams sessions to Latitude as OTLP traces.

Traces Hermes conversations, LLM calls, tool usage and memory operations to
Latitude. One Hermes turn becomes one trace: an ``interaction`` root span with
an ``llm_request`` child per model call, a ``tool_execution`` child per tool
call, and a ``gen_ai.memory.*`` child per memory read/write. Spans follow
Latitude's GenAI semantic conventions (``gen_ai.*``) so they render natively in
the Latitude trace viewer.

Activation is handled by the Hermes plugin system — this plugin only loads when
enabled via ``hermes plugins enable latitude``. At runtime it also requires
credentials; if they're missing the hooks are inert (fail-open: a telemetry
error never affects the agent).

Every setting is readable from two places, the environment winning: the env var
below, or ``plugins.entries.latitude.settings.<key>`` in the active profile's
``config.yaml``. Both ``config.yaml`` and ``.env`` are profile-scoped, so an
operator who gives each agent its own profile gets per-agent credentials, tags
and metadata for free. See ``docs/telemetry/hermes.md`` for the full table.

Required:
  LATITUDE_API_KEY (api_key)   - Latitude API key
  LATITUDE_PROJECT (project)   - Latitude project slug (or LATITUDE_PROJECT_SLUG)
"""

from __future__ import annotations

import contextlib
import contextvars
import json
import logging
import os
import ssl
import threading
from typing import Any, Callable, Dict, Iterator, List, Optional, Tuple


def _ssl_context() -> ssl.SSLContext:
    """Verified TLS context, preferring certifi's CA bundle.

    Some Python installs (notably python.org builds on macOS) ship without a
    usable system CA store, so a plain ``urlopen`` to https can raise
    CERTIFICATE_VERIFY_FAILED. Hermes's HTTP stack already depends on certifi,
    so use it when available; otherwise fall back to the system default.
    """
    try:
        import certifi

        return ssl.create_default_context(cafile=certifi.where())
    except Exception:
        return ssl.create_default_context()


_SSL_CONTEXT = _ssl_context()

logger = logging.getLogger(__name__)

SCOPE_NAME = "latitude-telemetry-hermes"
PKG_VERSION = "0.3.1"

DEFAULT_SERVICE_NAME = "hermes-agent"

# Bound on live trace state, so turns that never reach a clean finish
# (interrupted / tool-only final step) can't leak forever.
_MAX_RUNS = 256

# Bounds on the auxiliary registries that outlive a single run.
MAX_SESSIONS = 256
MAX_STREAM_WATCHES = 512
MAX_SUBAGENTS = 128

# Per-attribute content budget before middle-out truncation, and the export
# batch ceiling — the ingest cap is 32 MiB with no gzip decode, so payload size
# has to be controlled by construction.
DEFAULT_MAX_CONTENT_CHARS = 262_144
EXPORT_MAX_PAYLOAD_BYTES = 4 * 1024 * 1024
EXPORT_QUEUE_MAX = 512
EXPORT_MAX_ATTEMPTS = 3

# Same cap as the claude-code emitter: applied to a record body, never to the
# serialized array, so the attribute stays parseable JSON for the materializer.
MEMORY_RECORDS_CAP = 64 * 1024

REDACT_CACHE_MAX = 4_096
DEFAULT_REDACT_MASK = "******"

MAX_TAGS = 32
MAX_TAG_CHARS = 64
MAX_METADATA_KEYS = 64
MAX_METADATA_VALUE_CHARS = 1_024

_TRUE = {"1", "true", "yes", "on"}
_FALSE = {"0", "false", "no", "off"}


# ─────────────────────────── config ────────────────────────────────────────

# Every key is resolvable from the environment or from the plugin's own
# `config.yaml` settings block; env wins. Aliases exist where an emitter-neutral
# LATITUDE_* name predates the hermes-scoped one.
_ENV_ALIASES: Dict[str, Tuple[str, ...]] = {
    "api_key": ("LATITUDE_API_KEY",),
    "project": ("LATITUDE_PROJECT", "LATITUDE_PROJECT_SLUG"),
    "base_url": ("LATITUDE_BASE_URL",),
    "enabled": ("LATITUDE_HERMES_TELEMETRY_ENABLED", "LATITUDE_TELEMETRY_ENABLED"),
    "no_content": ("LATITUDE_HERMES_NO_CONTENT", "LATITUDE_NO_CONTENT"),
    "debug": ("LATITUDE_DEBUG",),
    "memory": ("LATITUDE_HERMES_MEMORY",),
    "memory_content": ("LATITUDE_HERMES_MEMORY_CONTENT",),
    "redact_secrets": ("LATITUDE_HERMES_REDACT_SECRETS",),
    "redact_attributes": ("LATITUDE_HERMES_REDACT_ATTRIBUTES",),
    "redact_mask": ("LATITUDE_HERMES_REDACT_MASK",),
    "stream_ttft": ("LATITUDE_HERMES_STREAM_TTFT",),
    "tool_definitions": ("LATITUDE_HERMES_TOOL_DEFINITIONS",),
    "max_content_chars": ("LATITUDE_HERMES_MAX_CONTENT_CHARS",),
    "aux_usage": ("LATITUDE_HERMES_AUX_USAGE",),
    "tags": ("LATITUDE_HERMES_TAGS", "LATITUDE_TAGS"),
    "metadata": ("LATITUDE_HERMES_METADATA", "LATITUDE_METADATA"),
    "agent.name": ("LATITUDE_HERMES_AGENT_NAME",),
    "agent.version": ("LATITUDE_HERMES_AGENT_VERSION",),
    "service_name": ("LATITUDE_HERMES_SERVICE_NAME",),
    "inherit_context": ("LATITUDE_HERMES_INHERIT_CONTEXT",),
    "export_traceparent": ("LATITUDE_HERMES_EXPORT_TRACEPARENT",),
}

_CONFIG_CACHE: Dict[str, Dict[str, Any]] = {}
_CONFIG_LOCK = threading.Lock()
_SETTINGS_BY_PROFILE: Dict[str, Optional[Callable[[str], Any]]] = {}
_DEFAULT_SETTINGS: Optional[Callable[[str], Any]] = None
_DEFAULT_PROFILE = ""
_ACTIVE_CONTEXT: contextvars.ContextVar[Optional[Tuple[str, Optional[Callable[[str], Any]]]]] = contextvars.ContextVar(
    "latitude_hermes_plugin_context", default=None
)
_ACTIVE_CONFIG: contextvars.ContextVar[Optional[Dict[str, Any]]] = contextvars.ContextVar(
    "latitude_hermes_config", default=None
)
_WARNED: set = set()


def _extract_settings(ctx: Any) -> Optional[Callable[[str], Any]]:
    try:
        return getattr(ctx, "get_config", None)
    except Exception:
        return None


def _extract_profile(ctx: Any) -> str:
    try:
        return str(getattr(ctx, "profile_name", "") or "")
    except Exception:
        return ""


def set_plugin_context(ctx: Any) -> None:
    """Capture the plugin facade at register() time, before any hook can fire."""
    global _DEFAULT_SETTINGS, _DEFAULT_PROFILE
    settings = _extract_settings(ctx)
    profile = _extract_profile(ctx)
    with _CONFIG_LOCK:
        _DEFAULT_SETTINGS = settings
        _DEFAULT_PROFILE = profile
        if profile:
            _SETTINGS_BY_PROFILE[profile] = settings
        _CONFIG_CACHE.clear()


@contextlib.contextmanager
def _bind_plugin_context(ctx: Any) -> Iterator[None]:
    """Bind a registered plugin ctx for the duration of a hook invocation."""
    token = _ACTIVE_CONTEXT.set((_extract_profile(ctx), _extract_settings(ctx)))
    try:
        yield
    finally:
        _ACTIVE_CONTEXT.reset(token)


@contextlib.contextmanager
def _bind_config(cfg: Dict[str, Any]) -> Iterator[None]:
    """Bind a pre-resolved config dict (used by the background exporter)."""
    token = _ACTIVE_CONFIG.set(cfg)
    try:
        yield
    finally:
        _ACTIVE_CONFIG.reset(token)


def _env(name: str, default: str = "") -> str:
    return os.environ.get(name, default).strip()


def _setting(key: str, settings: Optional[Callable[[str], Any]]) -> Any:
    """`plugins.entries.latitude.settings.<key>` from the profile's config.yaml."""
    if settings is None:
        return None
    try:
        return settings(key)
    except ValueError:  # a config path the facade refuses to expose
        return None
    except Exception:
        return None


def _raw(key: str, settings: Optional[Callable[[str], Any]]) -> Any:
    for name in _ENV_ALIASES.get(key, ()):
        value = _env(name)
        if value:
            return value
    return _setting(key, settings)


def _flag(key: str, default: bool, settings: Optional[Callable[[str], Any]]) -> bool:
    value = _raw(key, settings)
    if isinstance(value, bool):
        return value
    if value is None:
        return default
    text = str(value).strip().lower()
    if text in _TRUE:
        return True
    if text in _FALSE:
        return False
    return default


def _text(key: str, default: str, settings: Optional[Callable[[str], Any]]) -> str:
    value = _raw(key, settings)
    if value is None:
        return default
    text = str(value).strip()
    return text or default


def _number(key: str, default: int, settings: Optional[Callable[[str], Any]]) -> int:
    value = _raw(key, settings)
    if isinstance(value, bool):
        return default
    if isinstance(value, (int, float)):
        return int(value)
    if value is None:
        return default
    try:
        return int(str(value).strip())
    except ValueError:
        _warn_once(key, f"ignoring non-numeric {key}={value!r}")
        return default


def _string_list(key: str, settings: Optional[Callable[[str], Any]]) -> List[str]:
    value = _raw(key, settings)
    if value is None:
        return []
    if isinstance(value, (list, tuple)):
        return [str(v).strip() for v in value if str(v).strip()]
    text = str(value).strip()
    if not text:
        return []
    if text.startswith("["):
        try:
            parsed = json.loads(text)
        except ValueError:
            parsed = None
        if isinstance(parsed, list):
            return [str(v).strip() for v in parsed if str(v).strip()]
    return [part.strip() for part in text.split(",") if part.strip()]


def _string_map(key: str, settings: Optional[Callable[[str], Any]]) -> Dict[str, Any]:
    value = _raw(key, settings)
    if value is None:
        return {}
    if isinstance(value, dict):
        return dict(value)
    text = str(value).strip()
    if not text:
        return {}
    if text.startswith("{"):
        try:
            parsed = json.loads(text)
        except ValueError:
            parsed = None
        if isinstance(parsed, dict):
            return parsed
    out: Dict[str, Any] = {}
    for pair in text.split(","):
        name, sep, raw_value = pair.partition("=")
        if sep and name.strip():
            out[name.strip()] = raw_value.strip()
    return out


def _resolve_context() -> Tuple[str, Optional[Callable[[str], Any]]]:
    from .hermes import current_profile_name

    bound = _ACTIVE_CONTEXT.get()
    if bound is not None:
        profile, settings = bound
        if not profile:
            profile = current_profile_name() or _DEFAULT_PROFILE or "default"
        return profile, settings

    live_profile = current_profile_name()
    with _CONFIG_LOCK:
        if live_profile:
            if live_profile in _SETTINGS_BY_PROFILE:
                return live_profile, _SETTINGS_BY_PROFILE[live_profile]
            fallback = _DEFAULT_SETTINGS if _DEFAULT_PROFILE in ("", live_profile) else None
            return live_profile, fallback
        return _DEFAULT_PROFILE or "default", _DEFAULT_SETTINGS


def _load_config(profile: str, settings: Optional[Callable[[str], Any]]) -> Dict[str, Any]:
    api_key = _text("api_key", "", settings)
    project = _text("project", "", settings)
    return {
        "api_key": api_key,
        "project": project,
        "base_url": _text("base_url", "https://ingest.latitude.so", settings),
        "enabled": bool(_flag("enabled", True, settings) and api_key and project),
        "allow_content": not _flag("no_content", False, settings),
        "debug": _flag("debug", False, settings),
        "memory": _flag("memory", True, settings),
        "memory_content": _flag("memory_content", True, settings),
        "redact_secrets": _flag("redact_secrets", True, settings),
        "redact_attributes": _string_list("redact_attributes", settings),
        "redact_mask": _text("redact_mask", DEFAULT_REDACT_MASK, settings),
        "stream_ttft": _flag("stream_ttft", True, settings),
        "tool_definitions": _flag("tool_definitions", True, settings),
        "max_content_chars": max(1_024, _number("max_content_chars", DEFAULT_MAX_CONTENT_CHARS, settings)),
        "aux_usage": _flag("aux_usage", True, settings),
        "tags": _string_list("tags", settings),
        "metadata": _string_map("metadata", settings),
        "agent_name": _text("agent.name", "", settings),
        "agent_version": _text("agent.version", "", settings),
        "service_name": _text("service_name", DEFAULT_SERVICE_NAME, settings),
        "inherit_context": _flag("inherit_context", True, settings),
        # Off by default: it mutates process-wide os.environ, and Hermes runs each
        # turn on its own worker thread, so two concurrent tool calls would hand one
        # another's span to their children. child_env() is the safe path.
        "export_traceparent": _flag("export_traceparent", False, settings),
        "profile": profile,
    }


def _config() -> Dict[str, Any]:
    bound_cfg = _ACTIVE_CONFIG.get()
    if bound_cfg is not None:
        return bound_cfg
    profile, settings = _resolve_context()
    with _CONFIG_LOCK:
        cached = _CONFIG_CACHE.get(profile)
        if cached is not None:
            return cached
    loaded = _load_config(profile, settings)
    with _CONFIG_LOCK:
        return _CONFIG_CACHE.setdefault(profile, loaded)


def reset_config() -> None:
    """Drop the cached config so a credential added after import takes effect."""
    with _CONFIG_LOCK:
        _CONFIG_CACHE.clear()


def _debug(message: str) -> None:
    if _config().get("debug"):
        logger.info("Latitude tracing: %s", message)


def _warn_once(key: str, message: str) -> None:
    if key in _WARNED:
        return
    _WARNED.add(key)
    logger.warning("Latitude tracing: %s", message)
