import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { startApiServer } from './api/server';
import { runFeatherdTool } from './cli';
import { createDaemon } from './daemon';

import { parseArgs } from 'node:util';

async function main() {
  const argv = process.argv.slice(2);
  if (argv.length === 1 && (argv[0] === '--help' || argv[0] === '-h')) {
    console.log(
      'featherd [--data-root <path>] [--socket <path>] [--port <game-port>] [--enable-eval]',
    );
    return;
  }
  if (argv.length === 1 && argv[0] === '--version') {
    console.log('featherd 0.1.1');
    return;
  }
  const tool = process.argv[2];
  if (tool === '_build') {
    await runFeatherdTool(process.argv.slice(2));
    return;
  }
  if (tool && !tool.startsWith('-')) throw new Error('unknown daemon command: ' + tool);
  const { values } = parseArgs({
    args: argv,
    options: {
      'data-root': { type: 'string' },
      socket: { type: 'string' },
      port: { type: 'string' },
      'enable-eval': { type: 'boolean' },
    },
  });
  const port = Number(values.port ?? 3000);
  if (!Number.isInteger(port) || port < 0 || port > 65535) throw Error('Invalid game port');
  const dataRoot = path.resolve(
    values['data-root'] ||
      process.env.FEATHER_DATA_ROOT ||
      process.env.FEATHER_DATA_DIR ||
      path.join(os.homedir(), '.feather'),
  );
  fs.mkdirSync(dataRoot, { recursive: true });
  const socketPath = path.resolve(
    values.socket ||
      process.env.FEATHER_SOCKET ||
      path.join(os.homedir(), '.feather', 'daemon.sock'),
  );
  const enableEval =
    values['enable-eval'] ||
    (process.env.FEATHER_ENABLE_EVAL
      ? !['off', '0', 'false'].includes(process.env.FEATHER_ENABLE_EVAL.toLowerCase())
      : false);
  const pidFile = path.join(dataRoot, 'daemon.pid');
  if (fs.existsSync(pidFile)) {
    const pid = Number(fs.readFileSync(pidFile, 'utf8'));
    if (Number.isSafeInteger(pid) && pid > 0) {
      let alive = true;
      try {
        process.kill(pid, 0);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === 'ESRCH') alive = false;
      }
      if (alive) throw Error('Data root already in use by PID ' + pid);
    }
  }
  const daemon = await createDaemon({
    dataDir: dataRoot,
    gamePort: port,
    socketPath,
    enableExec: enableEval,
  });
  let api: Awaited<ReturnType<typeof startApiServer>> | undefined;
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await api?.close().catch(() => {});
    await daemon.close().catch(() => {});
    fs.rmSync(pidFile, { force: true });
    process.exit(0);
  };
  api = await startApiServer(daemon, {
    socketPath,
    onShutdown: () => void shutdown(),
  });
  fs.writeFileSync(pidFile, `${process.pid}\n`);
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  process.stderr.write(`featherd game http://127.0.0.1:${daemon.router.port}/instances/<id>/\n`);
  process.stderr.write(`featherd uds ${socketPath}\n`);
}

main().catch((error) => {
  const code = (error as { code?: string })?.code;
  const tool = process.argv[2] === '_build';
  if (tool) {
    console.error(
      code
        ? `${code}: ${error instanceof Error ? error.message : String(error)}`
        : error instanceof Error
          ? error.message
          : String(error),
    );
  } else {
    console.error(
      code ? `${code}: ${error instanceof Error ? error.message : String(error)}` : error,
    );
  }
  process.exit(1);
});
