import { describe, expect, it } from 'vitest';
import { proxyConfig, UsageError } from '../src/live.js';

const ENV = { HOME: '/home/b', OPENTAB_BUYER_TOKEN: '1492', OPENTAB_LINE_ID: '3', OPENTAB_WALLET_KEY_FILE: '/keys/w.export', FACILITATOR_URL: 'https://pay.example' };

describe('proxyConfig', () => {
  it('reads the options and the environment, with safe defaults', () => {
    const c = proxyConfig(['--seller', 'https://meter.example/'], ENV);
    expect(c).toMatchObject({
      origin: 'https://meter.example',
      mcpUrl: 'https://meter.example/mcp',
      buyerToken: 1492n,
      lineId: 3n,
      keyName: 'buyer',
      walletKeyFile: '/keys/w.export',
      facilitatorUrl: 'https://pay.example',
      keydSocket: '/home/b/.opentab/run/keyd.sock',
      grpc: { host: 'grpc.testnet.concordium.com', port: 20000 },
      bureau: { index: 13064n, subindex: 0n },
      tabId: null,
      open: null,
      maxPricePerCall: 3_000_000n,
      settleEveryMs: 60_000,
      settleOnExit: false,
      sellerChecks: true,
      stateFile: '/home/b/.opentab/mcp/tabs.json',
    });
  });

  it('takes open terms, a tab to attach and a price cap', () => {
    const c = proxyConfig(['--seller', 'http://localhost:8080', '--open-limit', '20000000', '--cycle-ms', '3600000', '--lanes', '8', '--tab', '35', '--max-price', '5000', '--no-seller-checks', '--settle-on-exit'], ENV);
    expect(c).toMatchObject({ origin: 'http://localhost:8080', open: { limit: 20_000_000n, cycleMs: 3_600_000n, maxLanes: 8 }, tabId: 35n, maxPricePerCall: 5000n, sellerChecks: false, settleOnExit: true });
  });

  it('refuses a missing or plain-http seller, a missing wallet and malformed numbers', () => {
    expect(() => proxyConfig([], ENV)).toThrow(UsageError);
    expect(() => proxyConfig(['--seller', 'http://meter.example'], ENV)).toThrow(/https/);
    expect(() => proxyConfig(['--seller', 'https://meter.example'], { ...ENV, OPENTAB_WALLET_KEY_FILE: undefined })).toThrow(/wallet-key/);
    expect(() => proxyConfig(['--seller', 'https://meter.example', '--lanes', '17'], ENV)).toThrow(/lanes/);
    expect(() => proxyConfig(['--seller', 'https://meter.example', '--max-price', '1.5'], ENV)).toThrow(/u64/);
    expect(() => proxyConfig(['--seller', 'https://meter.example', '--bogus'], ENV)).toThrow();
  });
});
