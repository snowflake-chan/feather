import assert from 'node:assert/strict';
import { SQLJS } from '../engine/dist/src/storage/sqljs.js';

const driver = new SQLJS();
await driver.init('');
const db = await new Promise((onReady, onError) => driver.open({ chunkSize: 10, onReady, onError }));
const result = [];
await new Promise((onDone, onError) => db.query({
  sqlExpr: 'SELECT ? + 1 AS value',
  params: [41],
  onReady: step => step(),
  onRows: (_, rows) => result.push(...rows),
  onDone,
  onError,
}));
assert.deepEqual(result, [[42]]);
await new Promise((onSuccess, onError) => db.close({ onSuccess, onError }));
console.log('SQLJS binding passed');
