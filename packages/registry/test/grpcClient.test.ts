import { describe, expect, it } from 'vitest';
import { createTestnetGrpcClient, TESTNET_CHANNEL_OPTIONS } from '../src/grpc.js';

describe('createTestnetGrpcClient', () => {
  it('keeps an idle channel from reusing a connection the load balancer dropped', () => {
    expect(TESTNET_CHANNEL_OPTIONS['grpc.keepalive_permit_without_calls']).toBe(1);
    expect(TESTNET_CHANNEL_OPTIONS['grpc.keepalive_time_ms']).toBeGreaterThanOrEqual(30_000);
    expect(TESTNET_CHANNEL_OPTIONS['grpc.keepalive_timeout_ms']).toBeLessThan(TESTNET_CHANNEL_OPTIONS['grpc.keepalive_time_ms']);
    // Under the ~10 min idle timeout of cloud load balancers.
    expect(TESTNET_CHANNEL_OPTIONS['grpc.client_idle_timeout_ms']).toBeLessThan(600_000);
  });

  it('builds a client without connecting', () => {
    expect(createTestnetGrpcClient({ host: '127.0.0.1', port: 1, timeoutMs: 1_000 })).toBeDefined();
  });
});
