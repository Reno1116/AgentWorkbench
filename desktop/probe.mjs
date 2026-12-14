// Exercise the real HTTP routes and UI with a temporary store and no quota requests.
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
const entry = name => pathToFileURL(join(process.argv[2], name)).href;
const { makeServer } = await import(entry('server.mjs'));
const { desktopLifecycle } = await import(entry('lib/desktop-lifecycle.mjs'));
const lifecycle = desktopLifecycle();
const server = makeServer({
  lifecycle, quotaService: { get: async () => ({ accounts: [] }) },
  control: { getQuotas: async () => ({ accounts: [] }), brocoExecImpl: async () => { throw Error('offline'); } },
});
server.listen(Number(process.env.AGENT_DIALOGUE_PORT), '127.0.0.1', () => lifecycle.connect(server));
