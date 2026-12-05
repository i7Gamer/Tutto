import { getClientAddress, type ConnectionSession, type OnlineServer, type OnlineServerSocket, type SocketContext } from './socketContext';
import { createSocketNamespaceAdmission } from './socketAttemptBudget';
import { registerRoomHandlers } from './socketRoomHandlers';
import { registerConfigHandlers } from './socketConfigHandlers';
import { registerRosterHandlers } from './socketRosterHandlers';
import { registerReactionHandlers } from './socketReactionHandlers';
import { registerGameStateHandlers } from './socketGameStateHandlers';
import { registerStatsHandlers } from './socketStatsHandlers';
// Keep the same address helper exported for its existing policy tests.
export { getClientAddress } from './socketContext';

// Every group of handlers gets the same context and registers its own
// listeners and its own per-connection rate limiters. Grouped by what they act
// on, which is also how the socket test suites are split (sockets.room,
// sockets.config, sockets.stats, ...). Order is not significant to socket.io
// dispatch; it is kept as it was for readability against the git history.
const REGISTRARS = [
  registerRoomHandlers,
  registerConfigHandlers,
  registerRosterHandlers,
  registerReactionHandlers,
  registerGameStateHandlers,
  registerStatsHandlers,
];

export const registerSocketHandlers = (io: OnlineServer): void => {
  const admitNamespace = createSocketNamespaceAdmission();
  io.use((socket, next) => {
    // A namespace can reopen on the same Engine.IO transport without an
    // initial handshake. It must not get unlimited fresh event budgets.
    if (!admitNamespace(socket.conn, getClientAddress(socket))) {
      next(new Error('Too many connections'));
      return;
    }
    next();
  });

  io.on('connection', (socket: OnlineServerSocket) => {
    // One per connection, shared by every handler registered below — see
    // ConnectionSession for why this is mutable state rather than a value.
    const session: ConnectionSession = { roomId: null, username: null };
    const context: SocketContext = { io, socket, session };

    for (const register of REGISTRARS) register(context);
  });
};
