// A stand-in for `ccd-signer-mcp` in tests: MCP over stdio (newline-delimited JSON-RPC 2.0).
// It parses the unsigned transaction hex exactly as ccd-signer does (web-sdk block-item
// deserialization), signs the V0/V1 signing digest with a TEST-ONLY seed from the environment,
// and answers like ccd-signer's sign_transaction tool. FAKE_SIGNER_MODE varies its behaviour.
import { AccountTransactionV0, AccountTransactionV1 } from '@concordium/web-sdk';
import * as ed from '@noble/ed25519';

const seed = Buffer.from(process.env.FAKE_SIGNER_SEED ?? '', 'hex');
const address = process.env.FAKE_SIGNER_ADDRESS ?? '';
const mode = process.env.FAKE_SIGNER_MODE ?? 'ok';

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function signTransaction(args) {
  const bytes = Buffer.from(args.transactionHex, 'hex');
  const body = new Uint8Array(bytes.subarray(1));
  const tx = bytes[0] === 3 ? AccountTransactionV1.deserialize(body) : AccountTransactionV0.deserialize(body);
  const digest = bytes[0] === 3 ? AccountTransactionV1.signDigest(tx) : AccountTransactionV0.signDigest(tx);
  const roleAddress = args.role === 'sender' ? tx.header.sender.address : tx.header.sponsor?.address;
  if (roleAddress !== address) {
    return { content: [{ type: 'text', text: `Address ${roleAddress} is not managed` }], isError: true };
  }
  const signature = Buffer.from(await ed.signAsync(digest, seed)).toString('hex');
  const out = {
    address: mode === 'wrong-address' ? 'x' : address,
    network: 'testnet',
    roleSigned: mode === 'wrong-role' ? (args.role === 'sender' ? 'sponsor' : 'sender') : args.role,
    newSignature: { 0: { 0: signature } },
    signatures: { sender: {}, sponsor: {} },
    isFullySigned: false,
    signatureRequirementsKnown: false,
    missingSignatures: { sender: 0, sponsor: 0 },
  };
  return { content: [{ type: 'text', text: JSON.stringify(out) }], structuredContent: out };
}

let buffered = '';
let pinged = false;
process.stdin.setEncoding('utf8');
process.stdin.on('data', async (chunk) => {
  buffered += chunk;
  for (let nl = buffered.indexOf('\n'); nl >= 0; nl = buffered.indexOf('\n')) {
    const line = buffered.slice(0, nl);
    buffered = buffered.slice(nl + 1);
    if (line.trim() === '') continue;
    const msg = JSON.parse(line);
    if (msg.method === 'initialize') {
      if (mode === 'crash') process.exit(3);
      send({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: msg.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'fake-ccd-signer', version: '0' } } });
    } else if (msg.method === 'tools/call') {
      if (!pinged) {
        pinged = true;
        send({ jsonrpc: '2.0', id: 'srv-1', method: 'ping' });
      }
      process.stderr.write('signing\n');
      send({ jsonrpc: '2.0', id: msg.id, result: await signTransaction(msg.params.arguments) });
    } else if (msg.id !== undefined && msg.method !== undefined) {
      send({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'method not found' } });
    }
  }
});
