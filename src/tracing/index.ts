// SPDX-License-Identifier: LicenseRef-LoopScale-Proprietary
// Copyright 2025-2026 The LoopScale Authors

/**
 * OpenTelemetry tracing for the LoopScale CLI.
 *
 * Disabled by default (opt-in via LOOPSCALE_TRACING_ENABLED=true).
 * When enabled, exports spans to the OTel Collector via OTLP/HTTP.
 * Graceful degradation: if collector is unreachable, spans are silently dropped.
 */

import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { AsyncLocalStorageContextManager } from '@opentelemetry/context-async-hooks';
import { CompositePropagator, W3CBaggagePropagator, W3CTraceContextPropagator } from '@opentelemetry/core';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { ATTR_SERVICE_NAME, ATTR_SERVICE_VERSION } from '@opentelemetry/semantic-conventions';
import { context, propagation, trace, SpanStatusCode } from '@opentelemetry/api';

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { version: CLI_VERSION } = require('../../package.json');

let provider: TracerProvider | null = null;

/**
 * Returns true if tracing is enabled via LOOPSCALE_TRACING_ENABLED=true.
 * Default: false (opt-in to avoid impacting CLI DX/startup time).
 */
function isEnabled(): boolean {
  const v = process.env.LOOPSCALE_TRACING_ENABLED;
  return v === 'true' || v === '1';
}

/**
 * Initialize OpenTelemetry tracing. Call once at CLI startup.
 * No-op if LOOPSCALE_TRACING_ENABLED is not set to true.
 */
export function initTracing(): void {
  if (!isEnabled()) return;

  const endpoint = process.env.LOOPSCALE_OTEL_ENDPOINT || 'http://localhost:4318/v1/traces';

  const resource = resourceFromAttributes({
    [ATTR_SERVICE_NAME]: 'loopscale-cli',
    [ATTR_SERVICE_VERSION]: CLI_VERSION,
    'deployment.environment': process.env.LOOPSCALE_ENV || 'development',
  });

  const exporter = new OTLPTraceExporter({
    url: endpoint,
    timeoutMillis: 2000,
  });

  provider = new TracerProvider({
    resource,
    spanProcessors: [new BatchSpanProcessor({ exporter, maxQueueSize: 512, scheduledDelayMillis: 1000 })],
  });
  // The SDK 1.x NodeTracerProvider.register() installed these two. Without the context manager
  // a span started inside another loses its parent; without the propagator no traceparent
  // reaches the API.
  context.setGlobalContextManager(new AsyncLocalStorageContextManager().enable());
  propagation.setGlobalPropagator(new CompositePropagator({
    propagators: [new W3CTraceContextPropagator(), new W3CBaggagePropagator()],
  }));
  trace.setGlobalTracerProvider(provider);
}

/**
 * Flush and shut down the tracer provider. Call at CLI exit.
 * Safe to call even if tracing was not initialized.
 */
export async function shutdownTracing(): Promise<void> {
  if (provider) {
    await provider.shutdown().catch(() => { /* ignore shutdown errors */ });
    provider = null;
    // The API keeps the first global it is given; releasing them lets initTracing run again.
    trace.disable();
    propagation.disable();
    context.disable();
  }
}

/**
 * Get the CLI tracer instance.
 */
export function getTracer() {
  return trace.getTracer('loopscale-cli', CLI_VERSION);
}

export { trace, SpanStatusCode };
