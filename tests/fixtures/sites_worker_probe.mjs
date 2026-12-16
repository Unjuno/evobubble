// Test-local bridge only. No network listener, real credentials, or hosted persistence.
// One JSON-RPC message per line, run from a Python test against an existing build.
import {DatabaseSync} from 'node:sqlite';
import {readFileSync, readdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {createInterface} from 'node:readline';
import {pathToFileURL} from 'node:url';

const build = resolve(process.argv[2]);
const migrations = resolve(build, 'drizzle');
const entry = pathToFileURL(resolve(build, 'server/index.js')).href;
const db = new DatabaseSync(':memory:');
for (const file of readdirSync(migrations).filter(f => f.endsWith('.sql')).sort()) {
  db.exec(readFileSync(resolve(migrations, file), 'utf8'));
}
const DB = {
  prepare(sql) {
    const query = db.prepare(sql);
    return {
      bind(...args) {
        return {
          first: async () => query.get(...args) ?? null,
          all: async () => ({results: query.all(...args)}),
          run: async () => query.run(...args),
        };
      },
    };
  },
};
const clients = {A: 'fixture-author', B: 'fixture-reviewer'};
let generation = 0;
let worker = (await import(entry)).default;
for await (const line of createInterface({input: process.stdin, crlfDelay: Infinity})) {
  const {actor, request, reconnect} = JSON.parse(line);
  if (!Object.hasOwn(clients, actor)) throw Error('unknown fixture actor');
  if (reconnect) worker = (await import(entry + '?reload=' + ++generation)).default;
  const response = await worker.fetch(new Request('https://fixture.invalid/mcp', {
    method: 'POST',
    headers: {'Content-Type': 'application/json', 'oai-authenticated-user-id': clients[actor]},
    body: JSON.stringify(request),
  }), {DB});
  if (response.status !== 200) throw Error('Unexpected worker status ' + response.status);
  console.log(JSON.stringify(await response.json()));
}
db.close();

