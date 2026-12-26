import path from 'node:path';

import { buildCommand } from './build';
interface ToolArgs {
  positionals: string[];
  values: Map<string, string>;
  flags: Set<string>;
}

function parseTool(argv: string[], values: string[], flags: string[]): ToolArgs {
  const result: ToolArgs = { positionals: [], values: new Map(), flags: new Set() };
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--') {
      result.positionals.push(...argv.slice(i + 1));
      break;
    }
    if (values.includes(token)) {
      const value = argv[++i];
      if (value === undefined) throw toolError('USAGE', `missing value for ${token}`);
      result.values.set(token, value);
      continue;
    }
    if (flags.includes(token)) {
      result.flags.add(token);
      continue;
    }
    if (token.startsWith('-')) throw toolError('USAGE', `unknown option: ${token}`);
    result.positionals.push(token);
  }
  return result;
}

function toolError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

// Private entry point for feather up <workspace>.
export async function runFeatherdTool(argv: string[]) {
  if (argv[0] !== '_build') throw toolError('USAGE', 'unknown command');
  return runBuild(argv.slice(1));
}

async function runBuild(argv: string[]) {
  const args = parseTool(argv, ['--output', '--project-version'], ['--json']);
  const workspace = args.positionals[0];
  if (!workspace) {
    throw toolError('USAGE', 'usage: featherd build <workspace> [--output <file>]');
  }
  const result = await buildCommand({
    root: path.resolve(workspace),
    output: args.values.get('--output'),
    version: args.values.get('--project-version'),
  });
  if (args.flags.has('--json')) {
    process.stdout.write(`${JSON.stringify({ ok: true, command: 'build', data: result })}\n`);
    return;
  }
  process.stdout.write(`built:  ${result.output}\n`);
  process.stdout.write(`map:    ${result.map}\n`);
  process.stdout.write(`content: ${result.contentHash}\n`);
}
