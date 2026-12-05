import { Server, Socket } from 'socket.io';
import { authorise, ownerStatus, type Admin, type Mode } from '../adminAuth';

/** Controller pages, so a change of owner reaches every admin and no player. */
export const ADMIN_ROOM = 'admins';

/** Tells every open controller page who runs the game now. */
export async function broadcastOwner(io: Server): Promise<void> {
    try {
        io.to(ADMIN_ROOM).emit('admin_status', await ownerStatus());
    } catch (err) {
        console.error('[Admin] could not read the game owner:', err);
    }
}

/**
 * The admin behind this command, or null after telling the page why not.
 * Every admin_* handler starts here; none of them trusts the socket alone.
 */
export async function gate(io: Server, socket: Socket, token: unknown, mode: Mode, action: string): Promise<Admin | null> {
    const before = (await ownerStatus()).owner;
    const result = await authorise(token, mode);
    if ('error' in result) {
        socket.emit(result.signIn ? 'admin_signed_out' : 'admin_denied', result.error);
        // A refused look (the player link, asked for on every state change by
        // a page that is only watching) is not worth a message on screen.
        if (mode !== 'read') socket.emit('error_message', result.error);
        return null;
    }
    socket.join(ADMIN_ROOM);
    if (before !== result.admin.email) {
        console.log(`[Admin] ${result.admin.email} now runs the game (was ${before ?? 'nobody'})`);
        await broadcastOwner(io);
    }
    console.log(`[Admin] ${result.admin.email}: ${action}`);
    return result.admin;
}
