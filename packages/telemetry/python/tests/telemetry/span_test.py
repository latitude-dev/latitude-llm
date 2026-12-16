"""Tests for tracer access via Latitude bootstrap."""

import json
import logging
import subprocess
import sys
import textwrap
from unittest.mock import patch

import pytest
from opentelemetry.sdk.resources import SERVICE_NAME, Resource
from opentelemetry.sdk.trace import TracerProvider
from opentelemetry.sdk.trace.export import SimpleSpanProcessor
from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
from opentelemetry.trace import Tracer

from latitude_telemetry import Latitude, init_latitude
from latitude_telemetry.constants import ATTRIBUTES, SCOPE_LATITUDE
from latitude_telemetry.sdk._deprecation import reset_project_slug_deprecation_warning_for_testing


class TestTracerAccess:
    """Tests that the tracer is properly exposed via Latitude()."""

    @pytest.fixture
    def latitude(self):
        """Create a latitude instance with mocked exporter."""
        with patch("latitude_telemetry.telemetry.latitude_span_processor.create_exporter"):
            lat = Latitude(
                api_key="test-api-key",
                project="test-project",
                disable_batch=True,
                tracer_provider=TracerProvider(),
            )
            yield lat
            lat.shutdown()

    def test_provider_is_exposed(self, latitude):
        """Test that latitude.provider is available."""
        assert latitude.provider is not None

    def test_tracer_can_be_obtained_from_provider(self, latitude):
        """Test that we can get a tracer from the provider."""
        tracer = latitude.provider.get_tracer("test")
        assert tracer is not None

    def test_tracer_can_start_span(self, latitude):
        """Test that we can create spans via the tracer."""
        tracer = latitude.provider.get_tracer("test")
        span = tracer.start_span("test-span")
        assert span is not None
        span.end()

    def test_tracer_start_as_current_span(self, latitude):
        """Test using start_as_current_span context manager."""
        tracer = latitude.provider.get_tracer("test")
        with tracer.start_as_current_span("test-span") as span:
            assert span is not None
            span.set_attribute("test.key", "test-value")

    def test_get_tracer_prefixes_latitude_scope(self):
        latitude_exporter = InMemorySpanExporter()
        lat = Latitude(
            api_key="test-api-key",
            project="test-project",
            disable_batch=True,
            tracer_provider=TracerProvider(),
            exporter=latitude_exporter,
        )

        tracer = lat.get_tracer("cloudflare-think")
        assert isinstance(tracer, Tracer)

        with tracer.start_as_current_span("ai-call"):
            pass

        lat.flush()

        spans = latitude_exporter.get_finished_spans()
        assert len(spans) == 1
        assert spans[0].instrumentation_scope.name == f"{SCOPE_LATITUDE}.cloudflare-think"

        lat.shutdown()

    def test_get_tracer_stamps_latitude_context_on_spans(self):
        latitude_exporter = InMemorySpanExporter()
        lat = Latitude(
            api_key="test-api-key",
            project="test-project",
            disable_batch=True,
            tracer_provider=TracerProvider(),
            exporter=latitude_exporter,
        )

        tracer = lat.get_tracer(
            "cloudflare-think",
            {
                "user_id": "user-1",
                "session_id": "session-1",
                "tags": ["think", "tool"],
                "metadata": {"turn": 1},
                "project": "project-override",
            },
        )
        span = tracer.start_span("ai-call")
        span.end()
        with tracer.start_as_current_span("active-ai-call"):
            pass
        lat.flush()

        spans = {span.name: span for span in latitude_exporter.get_finished_spans()}
        assert set(spans) == {"ai-call", "active-ai-call"}
        for finished_span in spans.values():
            attrs = finished_span.attributes
            assert attrs[ATTRIBUTES.user_id] == "user-1"
            assert attrs[ATTRIBUTES.session_id] == "session-1"
            assert json.loads(attrs[ATTRIBUTES.tags]) == ["think", "tool"]
            assert json.loads(attrs[ATTRIBUTES.metadata]) == {"turn": 1}
            assert attrs[ATTRIBUTES.project] == "project-override"

        lat.shutdown()

    def test_init_latitude_keeps_dict_compatibility(self):
        """Test that init_latitude keeps the previous dict return shape."""
        with patch("latitude_telemetry.telemetry.latitude_span_processor.create_exporter"):
            lat = init_latitude(
                api_key="test-api-key",
                project="test-project",
                disable_batch=True,
            )

            assert lat["provider"] is not None
            lat["flush"]()
            lat["shutdown"]()


def test_initialize_first_latitude_in_worker_thread():
    script = textwrap.dedent("""
        import signal
        from concurrent.futures import ThreadPoolExecutor

        from opentelemetry.sdk.trace import TracerProvider
        from opentelemetry.sdk.trace.export import SpanExportResult
        from opentelemetry.sdk.trace.export.in_memory_span_exporter import InMemorySpanExporter
        from opentelemetry.sdk.trace.sampling import ALWAYS_ON

        from latitude_telemetry import Latitude


        def initialize():
            exporter = InMemorySpanExporter()
            latitude = Latitude(
                api_key="test-key",
                tracer_provider=TracerProvider(shutdown_on_exit=False, sampler=ALWAYS_ON),
                exporter=exporter,
                disable_batch=True,
            )
            return latitude, exporter


        interrupts = (signal.SIGINT, signal.SIGTERM)
        original_handlers = [signal.getsignal(signum) for signum in interrupts]
        with ThreadPoolExecutor(max_workers=1) as executor:
            latitude, exporter = executor.submit(initialize).result(timeout=3)

        assert [signal.getsignal(signum) for signum in interrupts] == original_handlers
        with latitude.get_tracer("worker-thread").start_as_current_span("work"):
            pass
        latitude.flush()
        assert [span.name for span in exporter.get_finished_spans()] == ["work"]

        main_latitude, main_exporter = initialize()
        shutdown = signal.getsignal(signal.SIGTERM)
        assert callable(shutdown) and shutdown is signal.getsignal(signal.SIGINT)
        try:
            shutdown(signal.SIGTERM, None)
        except SystemExit as error:
            assert error.code == 0
            assert exporter.export(()) is SpanExportResult.FAILURE
            assert main_exporter.export(()) is SpanExportResult.SUCCESS
        else:
            raise AssertionError("The main-thread signal handler did not exit")
        finally:
            main_latitude.shutdown()
    """)
    result = subprocess.run([sys.executable, "-c", script], capture_output=True, text=True, timeout=10, check=False)
    assert result.returncode == 0, result.stderr


class TestServiceNameOverride:
    """`service.name` must be applied as a resource attribute, not as a span attribute."""

    def test_service_name_is_a_resource_attribute_when_latitude_owns_the_provider(self):
        """When Latitude creates its own provider, `service_name` lands on the resource (not as a span attribute)."""
        latitude_exporter = InMemorySpanExporter()

        lat = Latitude(
            api_key="test-api-key",
            project="test-project",
            disable_batch=True,
            # No tracer_provider: Latitude owns the provider.
            service_name="latitude-service",
            exporter=latitude_exporter,
        )

        tracer = lat.provider.get_tracer("svc-name-test")
        with tracer.start_as_current_span("llm-call") as span:
            span.set_attribute("gen_ai.system", "openai")

        lat.flush()

        finished = latitude_exporter.get_finished_spans()
        assert len(finished) == 1
        # Resource attribute carries the value (semantic-conventions-correct).
        assert finished[0].resource.attributes.get(SERVICE_NAME) == "latitude-service"
        # Span attribute does NOT carry service.name (which would be off-spec).
        assert "service.name" not in (finished[0].attributes or {})

        lat.shutdown()

    def test_service_name_is_ignored_when_piggy_backing(self):
        """When piggy-backing on a host provider, `service_name` is ignored — host resource wins."""
        host_exporter = InMemorySpanExporter()
        latitude_exporter = InMemorySpanExporter()
        host_provider = TracerProvider(resource=Resource.create({SERVICE_NAME: "host-service"}))
        host_provider.add_span_processor(SimpleSpanProcessor(host_exporter))

        lat = Latitude(
            api_key="test-api-key",
            project="test-project",
            disable_batch=True,
            tracer_provider=host_provider,
            service_name="latitude-service",  # explicitly passed — should be ignored
            exporter=latitude_exporter,
        )

        tracer = lat.provider.get_tracer("svc-name-piggy")
        with tracer.start_as_current_span("llm-call") as span:
            span.set_attribute("gen_ai.system", "openai")

        lat.flush()

        # Both exporters see the host's service.name — Latitude defers to the host.
        assert host_exporter.get_finished_spans()[0].resource.attributes.get(SERVICE_NAME) == "host-service"
        assert latitude_exporter.get_finished_spans()[0].resource.attributes.get(SERVICE_NAME) == "host-service"

        lat.shutdown()


class TestUnattachableProvider:
    """When the target provider has no `add_span_processor`, fall back with a warning."""

    def test_warns_and_falls_back_when_provider_cannot_be_attached(self, caplog):
        class OpaqueProvider:
            def get_tracer(self, *args, **kwargs):  # noqa: D401, ANN002, ANN003
                from opentelemetry.trace import NoOpTracer

                return NoOpTracer()

        opaque = OpaqueProvider()

        with (
            patch("latitude_telemetry.telemetry.latitude_span_processor.create_exporter"),
            caplog.at_level(logging.WARNING, logger="latitude_telemetry.sdk.init"),
        ):
            lat = Latitude(
                api_key="test-api-key",
                project="test-project",
                disable_batch=True,
                tracer_provider=opaque,  # type: ignore[arg-type]
            )

        assert any("Could not attach LatitudeSpanProcessor" in r.message for r in caplog.records)
        # Fallback creates a Latitude-owned provider that is NOT the passed-in opaque one.
        assert lat.provider is not opaque

        lat.shutdown()


class TestProjectArgRename:
    """The constructor accepts both `project` (new) and `project_slug` (deprecated)."""

    def setup_method(self):
        reset_project_slug_deprecation_warning_for_testing()

    def test_legacy_project_slug_still_works_and_logs_deprecation(self, caplog):
        with (
            patch("latitude_telemetry.telemetry.latitude_span_processor.create_exporter"),
            caplog.at_level(logging.WARNING, logger="latitude_telemetry.sdk._deprecation"),
        ):
            lat = Latitude(
                api_key="test-api-key",
                project_slug="legacy-slug",
                disable_batch=True,
                tracer_provider=TracerProvider(),
            )

        assert any("`project_slug` is deprecated" in r.message for r in caplog.records)
        lat.shutdown()

    def test_project_argument_does_not_log_deprecation(self, caplog):
        with (
            patch("latitude_telemetry.telemetry.latitude_span_processor.create_exporter"),
            caplog.at_level(logging.WARNING, logger="latitude_telemetry.sdk._deprecation"),
        ):
            lat = Latitude(
                api_key="test-api-key",
                project="my-project",
                disable_batch=True,
                tracer_provider=TracerProvider(),
            )

        assert not any("deprecated" in r.message for r in caplog.records)
        lat.shutdown()

    def test_get_tracer_project_slug_logs_get_tracer_deprecation(self, caplog):
        with (
            patch("latitude_telemetry.telemetry.latitude_span_processor.create_exporter"),
            caplog.at_level(logging.WARNING, logger="latitude_telemetry.sdk._deprecation"),
        ):
            lat = Latitude(
                api_key="test-api-key",
                project="my-project",
                disable_batch=True,
                tracer_provider=TracerProvider(),
            )
            lat.get_tracer("test", {"project_slug": "legacy-slug"})

        assert any("`project_slug` on get_tracer() is deprecated" in r.message for r in caplog.records)
        assert not any("`project_slug` on capture() is deprecated" in r.message for r in caplog.records)
        lat.shutdown()
