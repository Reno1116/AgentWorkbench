import { createConnection } from 'node:net';
import { createInterface } from 'node:readline';

// Only desktop-launched processes have a management channel. No HTTP stop route.
export function desktopLifecycle(env = process.env) {
  const pipe = env.WORKBENCH_PIPE;
  if (!pipe) return;
  const identity = { pid: process.pid, build: env.WORKBENCH_BUILD, instance: env.WORKBENCH_INSTANCE };
  const source = env.WORKBENCH_SOURCE_ROOT;
  delete env.WORKBENCH_SOURCE_ROOT;
  delete env.WORKBENCH_PIPE;
  delete env.WORKBENCH_BUILD;
  delete env.WORKBENCH_INSTANCE;
  let writes = 0, phase = 'starting';
  const state = {
    source, identity,
    begin() {
      if (phase !== 'active') return false;
      writes++;
      return true;
    },
    end() { writes--; },
    command(command) {
      if (phase === 'closing') return 'closing';
      if (command === 'activate') return phase = 'active';
      if (!state.roomsBusy || state.roomsBusy()) return 'tasks';
      if (writes) return 'writing';
      // Synchronous check and close gate in one turn of the event loop.
      if (command === 'stop') return phase = 'closing';
      return phase;
    },
    connect(server) {
      const socket = createConnection('\\\\.\\pipe\\' + pipe);
      socket.on('error', () => {});
      socket.on('close', () => {
        if (phase !== 'closing') setTimeout(() => state.connect(server), 1000).unref();
      });
      createInterface({ input: socket }).on('error', () => {}).on('line', line => {
        const result = state.command(line);
        socket.write(result + '\n');
        if (result === 'closing') {
          server.close(() => process.exit(0));
          server.closeAllConnections(); // includes idle event streams
          socket.end();
        }
      });
    },
  };
  return state;
}
