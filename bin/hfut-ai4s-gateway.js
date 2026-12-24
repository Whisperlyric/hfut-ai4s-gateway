#!/usr/bin/env node
// Entry point of the `hfut-ai4s-gateway` / `hfut-ai4s` commands.
// The Node version is checked before any TypeScript is loaded: older Node cannot run it.
const major = Number.parseInt(process.versions.node.split('.')[0], 10);
if (!(major >= 24)) {
  console.error(`hfut-ai4s-gateway 需要 Node.js 24 或更高版本，当前是 ${process.versions.node}。`);
  process.exit(1);
}

// A reader that walks away early (`hfut-ai4s status | head -1`) is not worth a stack trace.
// The error is only ignored: exiting from inside this handler trips a libuv assertion on Windows.
process.stdout.on('error', (error) => {
  if (error.code !== 'EPIPE') throw error;
});

const { main } = await import('../src/cli.ts');
process.exitCode = await main(process.argv.slice(2));
