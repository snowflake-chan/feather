import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ivm2ScriptServer } from './utils/script-server/ivm2/ivm2-script-socket-server';
export function createScriptServer(memoryMB: number, timeout: number) {
  const source = readFileSync(join(__dirname, 'assets/isolate/ivm2-script-entry.js'), 'utf8');
  return new Ivm2ScriptServer(source, memoryMB, timeout);
}
