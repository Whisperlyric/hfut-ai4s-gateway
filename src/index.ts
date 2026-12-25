import { APP_NAME, APP_VERSION, initializeDataDir, resolveConfig, type GatewayConfig } from './config.ts';
import { FileLog } from './file-log.ts';
import { HfutGateway } from './gateway.ts';
import { clientBaseUrls, isLoopbackAddress, localHost } from './util.ts';

for (const name of ['HFUT_AI_MODE', 'HFUT_AI_DIRECT_BASE']) {
  if (process.env[name]) {
    console.log(`Note: ${name} is no longer supported and is ignored; the gateway only uses the WebVPN route.`);
  }
}

// A configuration the gateway refuses is reported like a failed start: one line, no stack trace.
let config: GatewayConfig;
try {
  config = resolveConfig();
} catch (error) {
  console.log(`Failed to start gateway: ${error instanceof Error ? error.message : String(error)}`);
  process.exit(1);
}
let fileLog: FileLog | null = null;
const gateway = new HfutGateway(config, {
  onShutdown: () => {
    say('Stopping gateway as requested through the admin API...');
    gateway.stop().then(
      () => process.exit(0),
      () => process.exit(0),
    );
  },
});

// Started from a shortcut, this process has no visible console; the log file is the only trace.
function say(message: string): void {
  console.log(message);
  fileLog?.write(`[${new Date().toISOString()}] ${message}`);
}

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  say(`Received ${signal}; stopping gateway...`);
  try {
    await gateway.stop();
  } catch (error) {
    say(`Gateway stop failed: ${error instanceof Error ? error.message : String(error)}`);
  }
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

try {
  // The port comes first: while another instance holds it, this one must leave the data directory alone.
  const address = await gateway.start();
  const movedFrom = initializeDataDir(config);
  if (config.verbose) {
    fileLog = new FileLog(config.logFile, config.logMaxBytes);
    gateway.attachFileLog(fileLog);
  }
  say(`${APP_NAME} ${APP_VERSION} listening on http://${address.host}:${address.port}`);
  for (const { lan, url } of clientBaseUrls(config.host, address.port)) {
    say(lan ? `LAN client base URL: ${url} (devices must send HFUT_AI_CLIENT_KEY)` : `Client base URL: ${url}`);
  }
  if (!isLoopbackAddress(config.host)) {
    say('Devices on the network send HFUT_AI_CLIENT_KEY as x-gateway-key, or as the Bearer token');
  }
  say(`Status page: http://${localHost(config.host)}:${address.port}/`);
  if (movedFrom) say(`Moved the data directory from ${movedFrom} to ${config.dataDir}`);
  say(`Admin token file: ${config.adminTokenFile}`);
  say('Use Ctrl+C to stop.');
} catch (error) {
  // Nothing has been written to disk at this point, so the console is the only place left.
  const message = error instanceof Error ? error.message : String(error);
  if ((error as NodeJS.ErrnoException)?.code === 'EADDRINUSE') {
    console.log(`Failed to start gateway: EADDRINUSE: port ${config.port} is already in use.`);
  } else {
    console.log(`Failed to start gateway: ${message}`);
  }
  process.exit(1);
}
