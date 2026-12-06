/**
 * The node clients of the long-lived processes keep their HTTP/2 connection alive: the public node's
 * load balancer drops idle connections without telling the client, and a call sent on one hangs to
 * its deadline. keyd keeps its own copy of the registry's options (it does not depend on
 * @opentab/registry); this pins the two together. The facilitator depends on both.
 */
import { KEYD_GRPC_CHANNEL_OPTIONS } from '@opentab/keyd';
import { TESTNET_CHANNEL_OPTIONS } from '@opentab/registry';
import { describe, expect, it } from 'vitest';

describe('gRPC channel options', () => {
  it('keyd uses the same keepalive and idle options as the shared testnet client', () => {
    expect(KEYD_GRPC_CHANNEL_OPTIONS).toEqual(TESTNET_CHANNEL_OPTIONS);
  });

  it('pings an idle connection and reconnects an idle channel', () => {
    expect(TESTNET_CHANNEL_OPTIONS['grpc.keepalive_time_ms']).toBe(60_000);
    expect(TESTNET_CHANNEL_OPTIONS['grpc.keepalive_permit_without_calls']).toBe(1);
    expect(TESTNET_CHANNEL_OPTIONS['grpc.client_idle_timeout_ms']).toBeLessThan(600_000);
  });
});
