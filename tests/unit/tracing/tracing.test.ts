// SPDX-License-Identifier: LicenseRef-LoopScale-Proprietary
// Copyright 2025-2026 The LoopScale Authors

import { initTracing, shutdownTracing, getTracer } from '../../../src/tracing';
import { context, propagation, trace } from '@opentelemetry/api';

describe('tracing', () => {
  afterEach(async () => {
    await shutdownTracing();
    delete process.env.LOOPSCALE_TRACING_ENABLED;
    delete process.env.LOOPSCALE_OTEL_ENDPOINT;
  });

  it('does not crash when tracing is disabled (default)', () => {
    expect(() => initTracing()).not.toThrow();
    expect(() => getTracer()).not.toThrow();
  });

  it('registers a real TracerProvider when enabled', () => {
    process.env.LOOPSCALE_TRACING_ENABLED = 'true';
    process.env.LOOPSCALE_OTEL_ENDPOINT = 'http://localhost:4318/v1/traces';
    initTracing();

    // When enabled, the tracer should produce valid (non-zero) trace IDs
    const tracer = trace.getTracer('test-check');
    const span = tracer.startSpan('verify-provider');
    const traceId = span.spanContext().traceId;
    expect(traceId).toMatch(/^[a-f0-9]{32}$/);
    expect(traceId).not.toBe('00000000000000000000000000000000');
    span.end();
  });

  it('initializes when LOOPSCALE_TRACING_ENABLED=1', () => {
    process.env.LOOPSCALE_TRACING_ENABLED = '1';
    expect(() => initTracing()).not.toThrow();
  });

  it('does not initialize when LOOPSCALE_TRACING_ENABLED=false', () => {
    process.env.LOOPSCALE_TRACING_ENABLED = 'false';
    expect(() => initTracing()).not.toThrow();
  });

  it('shuts down gracefully even when not initialized', async () => {
    await expect(shutdownTracing()).resolves.not.toThrow();
  });

  it('shuts down gracefully after initialization', async () => {
    process.env.LOOPSCALE_TRACING_ENABLED = 'true';
    initTracing();
    await expect(shutdownTracing()).resolves.not.toThrow();
  });

  it('returns a tracer that can create spans with valid IDs', () => {
    process.env.LOOPSCALE_TRACING_ENABLED = 'true';
    initTracing();

    const tracer = getTracer();
    expect(tracer).toBeDefined();
    expect(typeof tracer.startSpan).toBe('function');

    const span = tracer.startSpan('test-span');
    expect(span).toBeDefined();
    expect(span.spanContext().traceId).toMatch(/^[a-f0-9]{32}$/);
    expect(span.spanContext().spanId).toMatch(/^[a-f0-9]{16}$/);
    span.end();
  });

  it('getTracer works even without initialization', () => {
    const tracer = getTracer();
    expect(tracer).toBeDefined();
    expect(typeof tracer.startSpan).toBe('function');
  });

  // NodeTracerProvider.register() used to install these two; the 3.x TracerProvider does not.
  it('makes a span started inside another its child', () => {
    process.env.LOOPSCALE_TRACING_ENABLED = 'true';
    initTracing();
    const tracer = getTracer();
    const parent = tracer.startSpan('parent');
    const child = context.with(trace.setSpan(context.active(), parent), () => tracer.startSpan('child'));
    expect(child.spanContext().traceId).toBe(parent.spanContext().traceId);
    // The SDK 1.x span exposes parentSpanId; 2.x and later expose parentSpanContext.
    const linked = child as unknown as { parentSpanContext?: { spanId: string }; parentSpanId?: string };
    expect(linked.parentSpanContext?.spanId ?? linked.parentSpanId).toBe(parent.spanContext().spanId);
    child.end();
    parent.end();
  });

  it('injects a W3C traceparent for the active span', () => {
    process.env.LOOPSCALE_TRACING_ENABLED = 'true';
    initTracing();
    const span = getTracer().startSpan('outgoing');
    const carrier: Record<string, string> = {};
    propagation.inject(trace.setSpan(context.active(), span), carrier);
    expect(carrier.traceparent).toBe(`00-${span.spanContext().traceId}-${span.spanContext().spanId}-01`);
    span.end();
  });

  it('can be initialized again after a shutdown', async () => {
    process.env.LOOPSCALE_TRACING_ENABLED = 'true';
    initTracing();
    await shutdownTracing();
    initTracing();
    const span = getTracer().startSpan('again');
    expect(span.spanContext().traceId).not.toBe('00000000000000000000000000000000');
    span.end();
  });
});
