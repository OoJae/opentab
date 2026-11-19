/**
 * The real Anthropic SDK client over {@link FakeClaudeClient}: its HTTP layer answers from the
 * script, so SDK features that cannot be stubbed at the `beta.messages` level (the tool runner, its
 * request building and its headers) run for real in tests. Test-only.
 */
import Anthropic from '@anthropic-ai/sdk';
import type { BetaContentBlock, BetaMessage } from '@anthropic-ai/sdk/resources/beta/messages/messages';
import { type FakeClaudeClient, fakeMessage } from './fake.js';

/** One HTTP request the SDK sent to the fake API. */
export interface FakeApiCall {
  readonly url: string;
  readonly headers: Headers;
  readonly body: Record<string, unknown>;
}

/**
 * A real `Anthropic` client whose `fetch` answers each request from `fake` (in the caller's
 * `withRoute` context). Every request's URL, headers and JSON body are kept in `calls`. A scripted
 * error becomes an API error response with its status (500 when it has none).
 */
export function fakeAnthropic(fake: FakeClaudeClient): Anthropic & { readonly calls: FakeApiCall[] } {
  const calls: FakeApiCall[] = [];
  const client = new Anthropic({
    apiKey: 'sk-ant-test-not-a-key',
    maxRetries: 0,
    fetch: async (input, init) => {
      const req = new Request(input, init);
      const body = JSON.parse(await req.text()) as Record<string, unknown>;
      calls.push({ url: req.url, headers: req.headers, body });
      try {
        const msg = await fake.beta.messages.create(body as never, { timeout: 60_000, maxRetries: 0, signal: req.signal });
        return new Response(JSON.stringify(msg), { status: 200, headers: { 'content-type': 'application/json', 'request-id': 'req_fake' } });
      } catch (e) {
        const status = (e as { status?: number }).status ?? 500;
        return new Response(JSON.stringify({ type: 'error', error: { type: 'api_error', message: 'fake failure' } }), {
          status,
          headers: { 'content-type': 'application/json' },
        });
      }
    },
  });
  return Object.assign(client, { calls });
}

let toolUseCounter = 0;

/** A turn that calls `calls` in order (`stop_reason: "tool_use"`), after an empty thinking block. */
export function toolTurn(...calls: readonly { readonly name: string; readonly input: unknown }[]): BetaMessage {
  const base = fakeMessage.text('');
  const content: BetaContentBlock[] = [{ type: 'thinking', thinking: '', signature: 'fake' }];
  for (const c of calls) {
    content.push({ type: 'tool_use', id: `toolu_fake_${++toolUseCounter}`, name: c.name, input: c.input, caller: { type: 'direct' } } as BetaContentBlock);
  }
  return { ...base, content, stop_reason: 'tool_use' };
}
