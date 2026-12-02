import { loadConfig } from './config.js';
import { Store } from './store.js';
import { BoardService } from './cards.js';
import { createHttp } from './http.js';
import { startAgentSocket } from './agent-socket.js';
import { pathToFileURL } from 'node:url';
import { resolve } from 'node:path';
import { PushService } from './push.js';

export async function start() {
  const config = await loadConfig();
  const store = new Store(); await store.load();
  const board = new BoardService(config, store);
  // Web Push only when configured: a server without `push` never notifies a phone
  const push = config.push || config.apns ? await new PushService(board).init() : undefined;
  await board.refresh();
  const socket = await startAgentSocket(board);
  const server = createHttp(board, undefined, push);
  try { await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(config.listen.port, config.listen.host, () => { server.off('error', reject); resolve(); }); }); }
  catch (error) { socket.close(); push?.close(); throw error; }
  console.log(`Forge listening on ${config.listen.host}:${(server.address() as import('node:net').AddressInfo).port}`);
  return { server, socket, board };
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  process.on('unhandledRejection', error => console.error('Unhandled rejection:', error instanceof Error ? error.name : 'unknown'));
  process.on('uncaughtException', error => console.error('Uncaught exception:', error.name));
  start().catch(error => { console.error(error.message); process.exitCode = 1; });
}
