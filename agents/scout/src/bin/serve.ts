/** Entry point of `pnpm start`: the Scout service (Railway sets PORT). */
import { startService } from '../service.js';

let service: Awaited<ReturnType<typeof startService>>;
try {
  service = await startService();
} catch (e) {
  process.stderr.write(`${JSON.stringify({ level: 'error', msg: 'scout failed to start', error: e instanceof Error ? e.message : String(e) })}\n`);
  process.exit(2);
}
const stop = (): void => {
  void service.close().then(() => process.exit(0));
};
process.once('SIGTERM', stop);
process.once('SIGINT', stop);
