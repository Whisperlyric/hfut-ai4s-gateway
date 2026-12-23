import { loadConfig } from './config.ts';
import { HfutGateway } from './gateway.ts';

const config = loadConfig();
const gateway = new HfutGateway(config);

let shuttingDown = false;
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`\nReceived ${signal}; stopping gateway...`);
  try {
    await gateway.stop();
  } catch (error) {
    console.error('Gateway stop failed:', error instanceof Error ? error.message : String(error));
  }
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

try {
  const address = await gateway.start();
  const mode = await gateway.modeManager.status();
  console.log(`Effective mode: ${mode.effectiveMode}`);
  console.log(`Client base URL: http://${address.host}:${address.port}/v1`);
  console.log(`Admin token file: ${config.adminTokenFile}`);
  console.log('Use Ctrl+C to stop.');
} catch (error) {
  console.error('Failed to start gateway:', error instanceof Error ? error.message : String(error));
  process.exit(1);
}
