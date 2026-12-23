import { setTimeout as wait } from 'node:timers/promises';
import type { BoardService } from '../src/cards.js';
import type { Server } from 'node:http';

export async function stopPolling(server: Server, board: BoardService) {
  await new Promise<void>(resolve => server.close(() => resolve()));
  // Closing cancels future ticks. A pass in progress can still rename state
  // or append sleeper.jsonl after the refresh promise settles.
  while (board.refreshing() || board['sleeperRunning']) await wait(10);
}
