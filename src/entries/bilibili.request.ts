import { createLogger, parseArguments, safeDone } from '../loon/runtime.js';
import { handleSponsorBlockRequest } from '../handlers/sponsorblock.js';

async function main(): Promise<void> {
  const config = parseArguments(typeof $argument !== 'undefined' ? $argument : undefined);
  const logger = createLogger(config.logLevel, 'BiliReq');

  try {
    const url = typeof $request !== 'undefined' && typeof $request.url === 'string' ? $request.url : '';
    if (!url) {
      safeDone({});
      return;
    }

    await handleSponsorBlockRequest(url, $request?.body, config, logger, $request?.headers);
  } catch (err) {
    logger.error('Request handler error:', err);
  }

  // Always pass the original request through Loon's native HTTP/2 transport untouched.
  safeDone({});
}

main().catch((err) => {
  try {
    console.log(`[BiliReq][ERROR] Unhandled failure: ${String(err)}`);
  } catch {
    // ignore
  }
  safeDone({});
});
