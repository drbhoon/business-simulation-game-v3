/**
 * Who may run the game, and which one of them is running it now.
 *
 * Identity. On hr.rdcc.ai nobody reaches /simgame/controller without signing
 * in: nginx asks the HR portal first, and lets through HR and the Operations
 * people HR has made game admins, passing the verified address on as
 * X-Auth-Email (X-Auth-Role says whether it is HR). nginx blanks that header on
 * every other path, so its presence on a request is itself proof that the
 * request came through the sign-in. The controller page swaps it for a
 * short-lived token at GET /controller/api/session and sends the token with
 * every admin command over the live connection, which nginx cannot gate.
 *
 * This replaced the password "admin123", which was written into the page every
 * player downloads, and which several commands did not even ask for.
 *
 * Tokens live 10 minutes and the page fetches a new one every 4. A game admin
 * HR revokes is refused the next one, so they are out within 10 minutes even
 * with the page left open.
 *
 * One game at a time, run by one person (Dr Bhoon, 2026-12-05). The game has a
 * single running game; whoever first acts on it, or starts a new one, owns it,
 * and every other admin is refused until it is over. Another admin may take it
 * over only when it has ended, when its owner has done nothing for 12 hours,
 * or when they are HR.
 */
import crypto from 'crypto';
import { query } from './db';

export type Admin = { email: string; hr: boolean };

const TOKEN_TTL_MS = 10 * 60 * 1000;
export const OWNER_IDLE_MS = 12 * 60 * 60 * 1000;

const tokens = new Map<string, Admin & { expires: number }>();

/** A fresh token for a person nginx has just vouched for. */
export function issueAdminToken(email: string, role: string | undefined): { token: string; expiresInMs: number } {
    const now = Date.now();
    for (const [key, value] of tokens) if (value.expires <= now) tokens.delete(key);
    const token = crypto.randomBytes(32).toString('hex');
    tokens.set(token, { email: email.trim().toLowerCase(), hr: role === 'HR_ADMIN', expires: now + TOKEN_TTL_MS });
    return { token, expiresInMs: TOKEN_TTL_MS };
}

export function adminFromToken(token: unknown): Admin | null {
    if (typeof token !== 'string' || !token) return null;
    const found = tokens.get(token);
    if (!found) return null;
    if (found.expires <= Date.now()) {
        tokens.delete(token);
        return null;
    }
    return { email: found.email, hr: found.hr };
}

export type Owner = { email: string | null; seenAt: string | null; phase: string };

export async function getOwner(): Promise<Owner> {
    const { rows } = await query(
        'SELECT owner_email as "email", owner_seen_at as "seenAt", phase FROM game_state WHERE id = 1',
    );
    return { email: rows[0]?.email || null, seenAt: rows[0]?.seenAt || null, phase: rows[0]?.phase || 'LOBBY' };
}

async function setOwner(email: string): Promise<void> {
    await query('UPDATE game_state SET owner_email = ?, owner_seen_at = ? WHERE id = 1', [email, new Date().toISOString()]);
}

function idle(owner: Owner): boolean {
    const seen = owner.seenAt ? Date.parse(owner.seenAt) : NaN;
    return Number.isNaN(seen) || Date.now() - seen > OWNER_IDLE_MS;
}

/** May this admin take the game from its owner (or start a new one over it)? */
export function mayTakeOver(admin: Admin, owner: Owner): boolean {
    return !owner.email || owner.email === admin.email || owner.phase === 'GAME_OVER' || idle(owner) || admin.hr;
}

/**
 * How an admin command may proceed:
 *   read      look only (the player link): owner, or nobody owns the game
 *   act       change the running game: owner; nobody owning it makes you owner
 *   new_game  start a new game: as "act", or anyone who may take over
 *   take_over become owner, if mayTakeOver allows it
 */
export type Mode = 'read' | 'act' | 'new_game' | 'take_over';

/** The admin, or a reason they may not do this. Records ownership as a side effect. */
export async function authorise(token: unknown, mode: Mode): Promise<{ admin: Admin } | { error: string; signIn?: boolean }> {
    const admin = adminFromToken(token);
    if (!admin) return { error: 'Your admin sign-in has expired. Reload the page to sign in again.', signIn: true };

    const owner = await getOwner();
    if (owner.email === admin.email) {
        await setOwner(admin.email);
        return { admin };
    }
    if (!owner.email && mode === 'read') return { admin };
    if (!owner.email || ((mode === 'new_game' || mode === 'take_over') && mayTakeOver(admin, owner))) {
        await setOwner(admin.email);
        return { admin };
    }
    return {
        error: `This game is being run by ${owner.email}. They must end it first`
            + (admin.hr ? '.' : ', or HR can take it over.'),
    };
}

/** What the controller page shows about who runs the game. */
export async function ownerStatus(): Promise<{ owner: string | null; ownerSeenAt: string | null; phase: string; ownerIdle: boolean }> {
    const owner = await getOwner();
    return { owner: owner.email, ownerSeenAt: owner.seenAt, phase: owner.phase, ownerIdle: Boolean(owner.email) && idle(owner) };
}
