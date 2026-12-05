import React, { useEffect, useRef, useState } from 'react';
import { useSocket } from '../contexts/SocketContext';
import { withBase, playerJoinUrl } from '../basePath';

// Types
interface Team {
    id: number;
    name: string;
}

interface AllocationResult {
    teamId: number;
    bidPricePaise: number;
    bidVolume: number;
    rank: number;
    allocatedVolume: number;
    allocationFactor: number;
}

const ControllerDashboard: React.FC = () => {
    const socket = useSocket();

    // Who is signed in. On hr.rdcc.ai nginx signs the person in before this
    // page loads; the server then hands out a short-lived token that goes with
    // every admin command (server/src/adminAuth.ts). Refreshed every 4 minutes,
    // so HR revoking a game admin locks them out within 10.
    const [admin, setAdmin] = useState<{ email: string; hr: boolean } | null>(null);
    const [signInProblem, setSignInProblem] = useState('');
    const tokenRef = useRef('');
    const isAuthenticated = admin !== null;

    // Who runs the game now. One game at a time, run by one person.
    const [ownerInfo, setOwnerInfo] = useState<{ owner: string | null; phase: string; ownerIdle: boolean } | null>(null);

    useEffect(() => {
        let stopped = false;
        const fetchSession = async () => {
            try {
                const res = await fetch(withBase('/controller/api/session'), { cache: 'no-store', credentials: 'same-origin' });
                if (!res.ok) throw new Error(String(res.status));
                const body = await res.json();
                if (stopped) return;
                tokenRef.current = body.token;
                setAdmin({ email: body.email, hr: Boolean(body.hr) });
                setSignInProblem('');
            } catch {
                if (stopped) return;
                tokenRef.current = '';
                setAdmin(null);
                setSignInProblem('Your admin access could not be confirmed. It may have been revoked, or your sign-in has expired.');
            }
        };
        fetchSession();
        const timer = setInterval(fetchSession, 4 * 60 * 1000);
        return () => { stopped = true; clearInterval(timer); };
    }, []);

    // Announce this page to the server once signed in, and follow who runs the game.
    useEffect(() => {
        if (!socket || !isAuthenticated) return;
        socket.emit('admin_hello', tokenRef.current);
        const onStatus = (st: { owner: string | null; phase: string; ownerIdle: boolean }) => setOwnerInfo(st);
        const onSignedOut = () => {
            tokenRef.current = '';
            setAdmin(null);
            setSignInProblem('Your admin sign-in has expired or been revoked.');
        };
        socket.on('admin_status', onStatus);
        socket.on('admin_signed_out', onSignedOut);
        // A reconnect drops the socket out of the admins' room: rejoin.
        const onConnect = () => socket.emit('admin_hello', tokenRef.current);
        socket.on('connect', onConnect);
        return () => {
            socket.off('admin_status', onStatus);
            socket.off('admin_signed_out', onSignedOut);
            socket.off('connect', onConnect);
        };
    }, [socket, isAuthenticated]);

    // Game Data
    const [gameState, setGameState] = useState<any>(null);
    const [teams, setTeams] = useState<Team[]>([]);
    const [allocations, setAllocations] = useState<AllocationResult[]>([]);
    const [financialsData, setFinancialsData] = useState<any[]>([]);
    const [leaderboardData, setLeaderboardData] = useState<any[]>([]);
    const [teamStatuses, setTeamStatuses] = useState<Record<number, { hasBidRM: boolean, hasBidAuction: boolean }>>({});
    const [msg, setMsg] = useState('');

    // The link players use for THIS game. Issued by the server, rotated on
    // every reset, and asked for only once the controller is authenticated.
    const [joinCode, setJoinCode] = useState('');
    const [copied, setCopied] = useState(false);

    useEffect(() => {
        if (!socket) return;
        if (!isAuthenticated) return;

        socket.emit('get_initial_state');
        socket.emit('admin_get_join_link', tokenRef.current);

        socket.on('join_link', ({ code }: { code: string }) => {
            setJoinCode(code);
            setCopied(false);
        });

        socket.on('game_state_update', (st) => {
            setGameState(st);
            // If we are past allocation phase, fetch results automatically
            if (['MONTH_START', 'CUSTOMER_AUCTION_PREROLL', 'CUSTOMER_AUCTION', 'MONTH_END'].includes(st.phase)) {
                socket.emit('get_allocations', { quarterId: st.currentQuarter || 1 });
            }
            // Fetch status whenever state changes
            socket.emit('get_team_status', { quarterId: st.currentQuarter || 1 });
        });

        socket.on('teams_update', (t) => setTeams(t));
        socket.on('team_status_update', (s) => setTeamStatuses(s));

        socket.on('allocation_results', (res) => {
            console.log("Received allocations:", res);
            setAllocations(res);
            if (res.length > 0) setMsg('Allocations Loaded');
        });

        socket.on('game_reset', (newState) => {
            setGameState(newState);
            setTeams([]);
            setAllocations([]);
            setTeamStatuses({});
            setMsg('Game has been reset to Lobby.');
        });

        socket.on('error_message', (m) => setMsg('Error: ' + m));

        // Financials Listeners
        socket.on('all_month_financials_results', (res) => {
            console.log("Controller received financials:", res);
            setFinancialsData(res);
        });

        socket.on('leaderboard_results', (res) => {
            setLeaderboardData(res);
        });

        socket.on('financials_updated', () => {
            // Optional: Trigger fetch if needed
            if (gameState) {
                socket.emit('get_all_month_financials', {
                    quarterId: gameState.currentQuarter || 1,
                    monthId: gameState.currentMonthWithinQuarter || 1
                });
            }
        });

        return () => {
            socket.off('join_link');
            socket.off('game_state_update');
            socket.off('teams_update');
            socket.off('team_status_update');
            socket.off('allocation_results');
            socket.off('game_reset');
            socket.off('error_message');
            socket.off('all_month_financials_results');
            socket.off('leaderboard_results');
            socket.off('financials_updated');
        };
    }, [socket, isAuthenticated, gameState]);

    // ... (rest of code)

    {/* Progress: Team List */ }
    <div className="bg-gray-800 p-4 rounded-lg border border-gray-700">
        <h3 className="text-sm font-bold mb-2 text-gray-200">Registered Teams ({teams.length})</h3>
        <ul className="space-y-1 max-h-40 overflow-y-auto custom-scrollbar">
            {teams.map(t => {
                const status = teamStatuses[t.id];
                let isSubmitted = false;

                // Determine if submitted based on phase
                if (gameState?.phase === 'LOBBY' || gameState?.phase === 'QUARTER_START' || gameState?.phase === 'QUARTER_PREROLL') {
                    isSubmitted = status?.hasBidRM || false;
                } else if (gameState?.phase === 'CUSTOMER_AUCTION' || gameState?.phase === 'CUSTOMER_AUCTION_PREROLL') {
                    isSubmitted = status?.hasBidAuction || false;
                }

                return (
                    <li key={t.id} className="flex justify-between items-center p-2 bg-gray-700/50 rounded text-xs">
                        <span className="font-medium text-white">{t.name}</span>
                        <div className="flex items-center gap-2">
                            <span className="text-gray-500">ID: {t.id}</span>
                            {isSubmitted ? (
                                <span className="text-green-400 font-bold px-1 bg-green-900/30 rounded">✅ Submitted</span>
                            ) : (
                                <span className="text-yellow-500 font-bold px-1 bg-yellow-900/30 rounded animate-pulse">⏳ Waiting</span>
                            )}
                        </div>
                    </li>
                );
            })}
        </ul>
    </div>

    // Fetch financials whenever we have a valid socket and gameState, or on specific phases
    useEffect(() => {
        if (!socket || !gameState) return;
        const m = gameState.currentMonthWithinQuarter || 1;
        // Fetch initially and when requested
        socket.emit('get_all_month_financials', { quarterId: gameState.currentQuarter || 1, monthId: m });

        const handleUpdate = () => {
            socket.emit('get_all_month_financials', { quarterId: gameState.currentQuarter || 1, monthId: m });
        };
        socket.on('financials_updated', handleUpdate);
        return () => { socket.off('financials_updated', handleUpdate); };
    }, [socket, gameState?.currentQuarter, gameState?.currentMonthWithinQuarter]);

    const startPreroll = () => {
        if (socket) socket.emit('admin_set_phase', { phase: 'QUARTER_PREROLL', token: tokenRef.current });
    };

    const [isProcessing, setIsProcessing] = useState(false);

    const openBidding = () => {
        if (socket) socket.emit('admin_set_phase', { phase: 'QUARTER_START', token: tokenRef.current });
    };

    // Reset IS "new game, new link" — the server rotates the code as part of
    // it and sends the new one back, so there is nothing else to press.
    const resetGame = () => {
        if (!socket) return;
        if (!window.confirm(
            'Start a new game?\n\nThis erases the current teams, bids and results, and issues a NEW player link. '
            + 'The link you shared for this game will stop working.'
        )) return;
        socket.emit('admin_reset_game', tokenRef.current);
        setAllocations([]);
        setMsg('New game started — share the new player link below.');
    };

    const copyPlayerLink = async () => {
        if (!joinCode) return;
        try {
            await navigator.clipboard.writeText(playerJoinUrl(joinCode));
            setCopied(true);
            setTimeout(() => setCopied(false), 2500);
        } catch {
            // Clipboard access can be refused by the browser. The link is in a
            // selectable field either way, so say what to do instead of failing
            // silently.
            setMsg('Could not copy automatically — select the link below and copy it.');
        }
    };

    const processAllocations = () => {
        if (socket && gameState) {
            setIsProcessing(true);
            setMsg("Processing...");
            socket.emit('admin_process_allocations', { quarterId: gameState.currentQuarter || 1, token: tokenRef.current });
            setTimeout(() => setIsProcessing(false), 2000);
        }
    };
    const handleProcessAllocation = processAllocations;

    // Not (or no longer) signed in as a game admin. On hr.rdcc.ai nginx sends
    // anyone without a sign-in to the portal first, so reloading is all it takes.
    if (!isAuthenticated) {
        return (
            <div className="min-h-screen bg-gray-900 flex items-center justify-center p-4">
                <div className="bg-gray-800 p-8 rounded shadow-lg border border-gray-700 w-full max-w-md text-center">
                    <h1 className="text-2xl font-bold text-white mb-4">Admin Controller</h1>
                    {signInProblem ? (
                        <>
                            <p className="text-gray-300 text-sm mb-6">{signInProblem}</p>
                            <button
                                onClick={() => window.location.reload()}
                                className="w-full bg-blue-600 hover:bg-blue-500 text-white font-bold py-3 rounded"
                            >
                                Sign in again
                            </button>
                        </>
                    ) : (
                        <p className="text-gray-400 text-sm">Checking your admin access…</p>
                    )}
                </div>
            </div>
        );
    }

    const owner = ownerInfo?.owner ?? null;
    const iRunIt = owner !== null && owner === admin?.email;
    const someoneElse = owner !== null && !iRunIt;
    const canTakeOver = someoneElse && Boolean(admin?.hr || gameState?.phase === 'GAME_OVER' || ownerInfo?.ownerIdle);
    const takeOver = () => {
        if (!socket) return;
        if (!window.confirm(`Take over this game from ${owner}?\n\nThey will no longer be able to run it.`)) return;
        socket.emit('admin_take_over', tokenRef.current);
        socket.emit('admin_get_join_link', tokenRef.current);
    };

    if (!gameState) return <div className="text-white p-10">Loading Controller State...</div>;

    return (
        <div className="p-6 bg-gray-900 text-white min-h-screen font-sans">
            {/* Header with Logo */}
            <div className="flex flex-col items-center mb-8 border-b border-gray-700 pb-4">
                <img src={withBase("/rdc_logo.png")} alt="RDC Logo" className="h-20 mb-4 object-contain" />
                <div className="flex justify-between items-center w-full">
                    <h1 className="text-3xl font-bold text-purple-400">Admin Controller</h1>
                    <div className="flex gap-4">
                        <div className="bg-gray-800 px-4 py-2 rounded">
                            <span className="text-xs text-gray-400 block">PHASE</span>
                            <span className="font-mono text-green-400 font-bold">{gameState.phase}</span>
                        </div>
                        <div className="bg-gray-800 px-4 py-2 rounded">
                            <span className="text-xs text-gray-400 block">QUARTER</span>
                            <div className="font-mono text-xl text-blue-400">{gameState.currentQuarter}</div>
                        </div>
                        <div className="bg-gray-800 px-4 py-2 rounded">
                            <span className="text-xs text-gray-400 block">MONTH</span>
                            <div className="font-mono text-xl text-yellow-400">{gameState.currentMonthWithinQuarter}</div>
                        </div>
                    </div>
                </div>
            </div>

            {/* Who is signed in, and who runs this game. */}
            <div className={`mb-6 p-4 rounded-lg border text-sm flex flex-wrap items-center justify-between gap-3 ${someoneElse ? 'bg-amber-900/30 border-amber-600 text-amber-100' : 'bg-gray-800 border-gray-700 text-gray-300'}`}>
                <div>
                    Signed in as <span className="font-bold text-white">{admin?.email}</span>{admin?.hr ? ' (HR)' : ''}.{' '}
                    {iRunIt && <>You are running this game.</>}
                    {!owner && <>Nobody is running this game yet. Your first action makes it yours.</>}
                    {someoneElse && (
                        <>This game is being run by <span className="font-bold text-white">{owner}</span>. You can watch, but not change it
                            {canTakeOver ? '.' : ' until they end it.'}</>
                    )}
                </div>
                {canTakeOver && (
                    <button onClick={takeOver} className="bg-amber-600 hover:bg-amber-500 text-white font-bold py-2 px-4 rounded">
                        Take over this game
                    </button>
                )}
            </div>

            <div className="grid grid-cols-1 lg:grid-cols-12 gap-6">
                {/* Left Col: Financials Data (Wider) */}
                <div className="lg:col-span-8 space-y-6">
                    <div className="bg-gray-800 p-6 rounded-lg border border-gray-700 shadow-xl">
                        <h3 className="text-xl font-bold mb-4 text-green-400 flex items-center gap-2">
                            <span>💰</span> Financials Overview (Quarter {gameState.currentQuarter || 1}, Month {gameState.currentMonthWithinQuarter || 1})
                        </h3>
                        <FinancialsTable
                            data={financialsData}
                            forceRefresh={() => socket?.emit('get_all_month_financials', { quarterId: gameState.currentQuarter || 1, monthId: gameState.currentMonthWithinQuarter || 1 })}
                            onRecalculate={() => socket?.emit('admin_recalculate_financials', { quarterId: gameState.currentQuarter || 1, token: tokenRef.current })}
                        />
                    </div>

                    {/* PER M³ COST ANALYSIS TABLE */}
                    <div className="bg-gray-800 p-6 rounded-lg border border-gray-700 shadow-xl">
                        <h3 className="text-xl font-bold mb-4 text-cyan-400 flex items-center gap-2">
                            <span>📊</span> Per m³ Cost Analysis (Quarter {gameState.currentQuarter || 1}, Month {gameState.currentMonthWithinQuarter || 1})
                        </h3>
                        <PerM3CostTable data={financialsData} />
                    </div>

                    {/* LEADERBOARD TABLE */}
                    <div className="bg-gray-800 p-6 rounded-lg border border-gray-700 shadow-xl">
                        <h3 className="text-xl font-bold mb-4 text-yellow-400 flex items-center gap-2">
                            <span>🏆</span> Cumulative Leaderboard
                        </h3>
                        <LeaderboardTable data={leaderboardData} />
                    </div>
                </div>

                {/* Right Col: Controls & Progress (Narrower) */}
                <div className="lg:col-span-4 space-y-6">
                    {msg && (
                        <div className="bg-blue-900/20 border-l-4 border-blue-500 p-4 font-mono text-sm text-blue-200 animate-pulse">
                            {msg}
                        </div>
                    )}

                    {/* Player link for the game running now. Only for the person
                        running it: the server sends nobody else the code. */}
                    {!someoneElse && <div className="bg-gray-800 p-6 rounded-lg border border-gray-700">
                        <h3 className="text-xl font-bold mb-1 text-gray-200">Player Link</h3>
                        <p className="text-xs text-gray-400 mb-4">
                            Share this with the teams. It works until you start a new game.
                        </p>

                        {joinCode ? (
                            <>
                                <div className="text-center mb-3">
                                    <div className="text-xs text-gray-500 uppercase tracking-wider">Game Code</div>
                                    <div className="text-3xl font-black tracking-[0.3em] text-purple-300">{joinCode}</div>
                                </div>
                                <input
                                    readOnly
                                    onFocus={e => e.currentTarget.select()}
                                    value={playerJoinUrl(joinCode)}
                                    className="w-full bg-gray-900 border border-gray-600 rounded p-2 text-xs text-gray-300 font-mono"
                                />
                                <button
                                    onClick={copyPlayerLink}
                                    className="w-full mt-3 bg-green-700 hover:bg-green-600 text-white font-bold py-2 rounded"
                                >
                                    {copied ? 'Copied ✓' : 'Copy Player Link'}
                                </button>
                            </>
                        ) : (
                            <p className="text-gray-500 text-sm italic">Loading link…</p>
                        )}
                    </div>}

                    {/* Game Controls. Disabled for anyone but the person running
                        the game; the server refuses them anyway. */}
                    <fieldset disabled={someoneElse} className={`bg-gray-800 p-6 rounded-lg border border-gray-700 min-w-0 ${someoneElse ? 'opacity-50' : ''}`}>
                        <h3 className="text-xl font-bold mb-4 text-gray-200">Game Flow Control</h3>

                        <div className="space-y-4">
                            {/* PHASE SPECIFIC ACTIONS */}
                            {gameState.phase === 'LOBBY' && (
                                <button
                                    onClick={startPreroll}
                                    className="w-full bg-blue-600 hover:bg-blue-500 text-white font-bold py-3 rounded shadow-lg"
                                >
                                    Start RM & TM BID - M{gameState.currentMonthWithinQuarter || 1}
                                </button>
                            )}

                            {gameState.phase === 'QUARTER_PREROLL' && (
                                <div className="space-y-2 p-4 bg-gray-700/50 rounded border border-blue-500/30">
                                    <div className="text-sm text-blue-200 mb-2">
                                        <span className="animate-pulse">●</span> Teams: "Get Ready..."
                                    </div>
                                    <button
                                        onClick={openBidding}
                                        className="w-full bg-green-600 hover:bg-green-500 text-white font-bold py-3 rounded shadow-lg animate-pulse"
                                    >
                                        OPEN BIDDING NOW
                                    </button>
                                </div>
                            )}

                            {gameState.phase === 'QUARTER_START' && (
                                <div className="space-y-2">
                                    <div className="text-sm text-gray-400 mb-2">Wait for all bids...</div>
                                    <button
                                        onClick={handleProcessAllocation}
                                        disabled={isProcessing}
                                        className={`w-full py-3 rounded font-bold shadow-lg transition-all transform hover:scale-[1.02] ${isProcessing ? 'bg-gray-600 cursor-not-allowed' : 'bg-yellow-600 hover:bg-yellow-500 text-white'}`}
                                    >
                                        {isProcessing ? "Processing..." : `Allocate RM & TM - M${gameState.currentMonthWithinQuarter || 1}`}
                                    </button>
                                </div>
                            )}

                            {gameState.phase === 'MONTH_START' && (
                                <button
                                    onClick={() => socket?.emit('admin_set_phase', { phase: 'CUSTOMER_AUCTION_PREROLL', token: tokenRef.current })}
                                    className="w-full bg-purple-600 hover:bg-purple-500 text-white font-bold py-3 rounded shadow-lg"
                                >
                                    Start Sale Auction - M{gameState.currentMonthWithinQuarter || 1}
                                </button>
                            )}

                            {gameState.phase === 'CUSTOMER_AUCTION_PREROLL' && (
                                <div className="space-y-2 p-4 bg-gray-700/50 rounded border border-purple-500/30">
                                    <div className="text-sm text-purple-200 mb-2">
                                        <span className="animate-pulse">●</span> Teams: "Get Ready for Auction..."
                                    </div>
                                    <button
                                        onClick={() => socket?.emit('admin_set_phase', { phase: 'CUSTOMER_AUCTION', token: tokenRef.current })}
                                        className="w-full bg-pink-600 hover:bg-pink-500 text-white font-bold py-3 rounded shadow-lg animate-pulse"
                                    >
                                        START CUSTOMER AUCTION
                                    </button>
                                </div>
                            )}

                            {gameState.phase === 'CUSTOMER_AUCTION' && (
                                <div className="space-y-2">
                                    <div className="p-4 bg-gray-700/30 rounded text-center text-gray-400 text-sm">
                                        Monitor Auction Bids
                                    </div>
                                    <button
                                        onClick={() => socket?.emit('admin_process_customer_allocations', { quarterId: gameState.currentQuarter || 1, token: tokenRef.current })}
                                        className="w-full bg-pink-600 hover:bg-pink-500 text-white font-bold py-3 rounded shadow-lg animate-pulse"
                                    >
                                        Declare Sales Auction - M{gameState.currentMonthWithinQuarter || 1}
                                    </button>
                                </div>
                            )}

                            {gameState.phase === 'MONTH_END' && (
                                <div className="space-y-2">
                                    <button
                                        onClick={() => socket?.emit('admin_recalculate_financials', { quarterId: gameState.currentQuarter || 1, token: tokenRef.current })}
                                        className="w-full bg-yellow-600 hover:bg-yellow-500 text-white font-bold py-2 px-4 rounded text-sm shadow mb-2"
                                    >
                                        🔄 Recalculate Financials
                                    </button>
                                    <button
                                        onClick={() => socket?.emit('admin_advance_month', { quarterId: gameState.currentQuarter || 1, token: tokenRef.current })}
                                        className="w-full bg-green-600 hover:bg-green-500 text-white font-bold py-3 px-4 rounded text-sm shadow"
                                    >
                                        Increment Month
                                    </button>
                                    <button
                                        onClick={() => socket?.emit('admin_end_game', tokenRef.current)}
                                        className="w-full bg-red-700 hover:bg-red-600 text-white font-bold py-2 px-4 rounded text-sm shadow mt-4 border border-red-500"
                                    >
                                        🏁 END GAME NOW
                                    </button>
                                </div>
                            )}

                            {gameState.phase === 'GAME_OVER' && (
                                <div className="space-y-4 p-4 bg-gray-700/50 rounded border border-yellow-500/50 animate-pulse">
                                    <div className="text-center">
                                        <h3 className="text-2xl font-black text-yellow-500 mb-2">GAME OVER</h3>
                                        <p className="text-gray-300 text-sm">Teams are viewing the final leaderboard.</p>
                                    </div>
                                    <button
                                        onClick={resetGame}
                                        className="w-full bg-blue-600 hover:bg-blue-500 text-white font-bold py-3 rounded shadow-lg"
                                    >
                                        RESET & START NEW GAME
                                    </button>
                                </div>
                            )}

                            <hr className="border-gray-700 my-4" />

                            <button
                                onClick={resetGame}
                                title="Erases teams, bids and results, and issues a new player link. The current link stops working."
                                className="w-full bg-red-900/40 hover:bg-red-900 text-red-300 font-bold py-2 rounded border border-red-800 text-sm"
                            >
                                Start New Game (new player link)
                            </button>
                        </div>
                    </fieldset>

                    {/* Progress: Team List */}
                    <div className="bg-gray-800 p-4 rounded-lg border border-gray-700 mb-6">
                        <h3 className="text-sm font-bold mb-2 text-gray-200">Registered Teams ({teams.length})</h3>
                        <ul className="space-y-1 max-h-40 overflow-y-auto custom-scrollbar">
                            {teams.map(t => {
                                const status = teamStatuses[t.id];
                                let isSubmitted = false;

                                // Determine if submitted based on phase
                                if (gameState?.phase === 'LOBBY' || gameState?.phase === 'QUARTER_START' || gameState?.phase === 'QUARTER_PREROLL') {
                                    isSubmitted = status?.hasBidRM || false;
                                } else if (gameState?.phase === 'CUSTOMER_AUCTION' || gameState?.phase === 'CUSTOMER_AUCTION_PREROLL') {
                                    isSubmitted = status?.hasBidAuction || false;
                                }

                                return (
                                    <li key={t.id} className="flex justify-between items-center p-2 bg-gray-700/50 rounded text-xs">
                                        <span className="font-medium text-white">{t.name}</span>
                                        <div className="flex items-center gap-2">
                                            <span className="text-gray-500">ID: {t.id}</span>
                                            {isSubmitted ? (
                                                <span className="text-green-400 font-bold px-1 bg-green-900/30 rounded">✅ Submitted</span>
                                            ) : (
                                                <span className="text-yellow-500 font-bold px-1 bg-yellow-900/30 rounded animate-pulse">⏳ Waiting</span>
                                            )}
                                        </div>
                                    </li>
                                );
                            })}
                        </ul>
                    </div>

                    {/* Progress: RM Allocations */}
                    {allocations.length > 0 && gameState.phase !== 'MONTH_END' && (
                        <div className="bg-gray-800 p-4 rounded-lg border border-gray-700 shadow-xl">
                            <h3 className="text-sm font-bold mb-3 text-yellow-400 flex items-center gap-2 uppercase">
                                <span>📊</span> RM Allocation
                            </h3>
                            <div className="overflow-x-auto max-h-60 overflow-y-auto">
                                <table className="w-full text-left text-xs text-gray-300">
                                    <thead className="bg-gray-700/50 sticky top-0">
                                        <tr>
                                            <th className="p-2">Team</th>
                                            <th className="p-2 text-right">RM Bid Price (₹)</th>
                                            <th className="p-2 text-right">RM Bid Qty</th>
                                            <th className="p-2 text-center">Rank</th>
                                            <th className="p-2 text-right">RM Allocated (%)</th>
                                            <th className="p-2 text-right">RM Allocated Qty</th>
                                            <th className="p-2 text-right">TM Bid Qty/Mo</th>
                                            <th className="p-2 text-right">TM Allocated/Mo</th>
                                        </tr>
                                    </thead>
                                    <tbody className="divide-y divide-gray-700">
                                        {allocations.map((row: any) => (
                                            <tr key={row.teamId} className="hover:bg-gray-700/30">
                                                <td className="p-2 font-bold text-white">{row.teamId}</td>
                                                <td className="p-2 text-right text-green-300">{(row.bidPricePaise / 100).toLocaleString()}</td>
                                                <td className="p-2 text-right text-gray-300">{row.bidVolume.toLocaleString()}</td>
                                                <td className="p-2 text-center font-bold text-yellow-500">#{row.rank}</td>
                                                <td className="p-2 text-right text-gray-400">{(row.allocationFactor * 100).toFixed(0)}%</td>
                                                <td className="p-2 text-right font-bold text-white">{row.allocatedVolume.toLocaleString()}</td>
                                                <td className="p-2 text-right text-blue-300">{row.tmCount || 0}</td>
                                                <td className="p-2 text-right font-bold text-blue-400">{row.tmCount || 0}</td>
                                            </tr>
                                        ))}
                                    </tbody>
                                </table>
                            </div>
                        </div>
                    )}

                    {/* Progress: Customer Allocations */}
                    {gameState.phase === 'MONTH_END' && (
                        <div className="bg-gray-800 p-4 rounded-lg border border-gray-700 shadow-xl">
                            <h3 className="text-sm font-bold mb-3 text-pink-400 flex items-center gap-2 uppercase">
                                <span>🚀</span> Customer Allocation
                            </h3>
                            <CustomerAllocationTable socket={socket} quarterId={gameState.currentQuarter || 1} />
                        </div>
                    )}


                </div>
            </div>
        </div>
    );
};

// Helper Component for Customer Table
const CustomerAllocationTable = ({ socket, quarterId }: { socket: any, quarterId: number }) => {
    const [data, setData] = useState<any[]>([]);

    useEffect(() => {
        if (!socket) return;
        socket.emit('get_customer_allocations', { quarterId });
        socket.on('customer_allocation_results', (res: any) => setData(res));
        return () => { socket.off('customer_allocation_results'); };
    }, [socket, quarterId]);

    if (data.length === 0) return <div className="text-gray-500 italic">No customer allocations yet.</div>;

    return (
        <div className="overflow-x-auto">
            <table className="w-full text-left text-sm text-gray-300">
                <thead className="bg-gray-700/50 text-xs uppercase font-bold text-gray-400">
                    <tr>
                        <th className="p-3">Customer</th>
                        <th className="p-3">Rank</th>
                        <th className="p-3">Team ID</th>
                        <th className="p-3 text-right">Ask Price</th>
                        <th className="p-3 text-right">Allocated Vol</th>
                    </tr>
                </thead>
                <tbody className="divide-y divide-gray-700">
                    {data.map((row, i) => (
                        <tr key={i} className="hover:bg-gray-700/30 transition-colors">
                            <td className="p-3 font-bold text-pink-300">{row.customerId}</td>
                            <td className="p-3 font-bold text-white">#{row.rank}</td>
                            <td className="p-3">{row.teamId}</td>
                            <td className="p-3 text-right text-green-300">₹{(row.bidPricePaise / 100).toLocaleString()}</td>
                            <td className="p-3 text-right font-bold text-white">{row.allocatedVolume.toLocaleString()}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
};

const FinancialsTable = ({ data, forceRefresh, onRecalculate }: { data: any[], forceRefresh: () => void, onRecalculate: () => void }) => {
    if (!data || data.length === 0) {
        return (
            <div className="flex flex-col gap-2 p-4 bg-gray-900/50 rounded">
                <div className="text-gray-500 italic">No financial data found.</div>
                <div className="flex gap-2">
                    <button
                        onClick={forceRefresh}
                        className="text-xs bg-blue-700 hover:bg-blue-600 text-white px-3 py-1 rounded"
                    >
                        Refresh View
                    </button>
                    <button
                        onClick={onRecalculate}
                        className="text-xs bg-yellow-700 hover:bg-yellow-600 text-white px-3 py-1 rounded"
                    >
                        Force Recalculate (Server)
                    </button>
                </div>
            </div>
        );
    }

    return (
        <div className="overflow-x-auto relative">
            <button
                onClick={forceRefresh}
                className="absolute top-0 right-0 text-xs bg-gray-700 hover:bg-gray-600 text-white px-2 py-1 rounded z-10"
                title="Refresh Financials"
            >
                ↻
            </button>
            <table className="w-full text-left text-xs text-gray-300">
                <thead className="bg-gray-700/50 text-xs uppercase font-bold text-gray-400 sticky top-0">
                    <tr>
                        <th className="p-2">Team</th>
                        <th className="p-2 text-right">Sales Vol</th>
                        <th className="p-2 text-right">Revenue</th>
                        <th className="p-2 text-right">RM Cost</th>
                        <th className="p-2 text-right">TM Cost</th>
                        <th className="p-2 text-right">Prod Cost</th>
                        <th className="p-2 text-right">Expenses</th>
                        <th className="p-2 text-right">EBITDA</th>
                        <th className="p-2 text-right">Opening Cash</th>
                        <th className="p-2 text-right">Closing Cash</th>
                        <th className="p-2 text-right">RM Balance</th>
                        <th className="p-2 text-right">TM Count</th>
                    </tr>
                </thead>
                <tbody className="divide-y divide-gray-700">
                    {data.map((row, i) => (
                        <tr key={i} className="hover:bg-gray-700/30 transition-colors">
                            <td className="p-2 font-bold text-white">
                                {row.team_name} <span className="text-gray-500 text-xs font-normal">({row.team_id})</span>
                            </td>
                            <td className="p-2 text-right text-cyan-300">{(row.sales_volume || 0).toLocaleString()} m³</td>
                            <td className="p-2 text-right text-green-300">₹{((row.revenue_paise || 0) / 100).toLocaleString()}</td>
                            <td className="p-2 text-right text-orange-300">₹{((row.rm_cost_paise || 0) / 100).toLocaleString()}</td>
                            <td className="p-2 text-right text-blue-300">₹{((row.tm_cost_paise || 0) / 100).toLocaleString()}</td>
                            <td className="p-2 text-right text-purple-300">₹{((row.prod_cost_paise || 0) / 100).toLocaleString()}</td>
                            <td className="p-2 text-right text-red-300">₹{((row.expenses_paise || 0) / 100).toLocaleString()}</td>
                            <td className={`p-2 text-right font-bold ${(row.ebitda_paise || 0) >= 0 ? 'text-green-400' : 'text-red-400'}`}>
                                ₹{((row.ebitda_paise || 0) / 100).toLocaleString()}
                            </td>
                            <td className="p-2 text-right text-gray-400">₹{((row.cash_opening_paise || 0) / 100).toLocaleString()}</td>
                            <td className="p-2 text-right text-white font-mono">₹{((row.cash_closing_paise || 0) / 100).toLocaleString()}</td>
                            <td className="p-2 text-right text-yellow-300">{(row.rm_closing_balance || 0).toLocaleString()} m³</td>
                            <td className="p-2 text-right text-cyan-300">{row.tm_count_current || 0}</td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
};

// Helper Component for Per m³ Cost Analysis Table
const PerM3CostTable = ({ data }: { data: any[] }) => {
    if (!data || data.length === 0) {
        return <div className="text-gray-500 italic p-4">No data available for cost analysis.</div>;
    }

    return (
        <div className="overflow-x-auto">
            <table className="w-full text-left text-xs text-gray-300">
                <thead className="bg-gray-700/50 text-xs uppercase font-bold text-gray-400 sticky top-0">
                    <tr>
                        <th className="p-2">Team</th>
                        <th className="p-2 text-right">Sales Vol (m³)</th>
                        <th className="p-2 text-right">RM/m³</th>
                        <th className="p-2 text-right">TM/m³</th>
                        <th className="p-2 text-right">Prod/m³</th>
                        <th className="p-2 text-right">Total Cost/m³</th>
                        <th className="p-2 text-right">Revenue/m³</th>
                        <th className="p-2 text-right">EBITDA/m³</th>
                    </tr>
                </thead>
                <tbody className="divide-y divide-gray-700">
                    {data.map((row, i) => {
                        const salesVol = row.sales_volume || 0;
                        const rmPerM3 = salesVol > 0 ? (row.rm_cost_paise || 0) / salesVol / 100 : 0;
                        const tmPerM3 = salesVol > 0 ? (row.tm_cost_paise || 0) / salesVol / 100 : 0;
                        const prodPerM3 = salesVol > 0 ? (row.prod_cost_paise || 0) / salesVol / 100 : 0;
                        const totalCostPerM3 = rmPerM3 + tmPerM3 + prodPerM3;
                        const revenuePerM3 = salesVol > 0 ? (row.revenue_paise || 0) / salesVol / 100 : 0;
                        const ebitdaPerM3 = salesVol > 0 ? (row.ebitda_paise || 0) / salesVol / 100 : 0;

                        return (
                            <tr key={i} className="hover:bg-gray-700/30 transition-colors">
                                <td className="p-2 font-bold text-white">
                                    {row.team_name} <span className="text-gray-500 text-xs font-normal">({row.team_id})</span>
                                </td>
                                <td className="p-2 text-right text-cyan-300">{salesVol.toLocaleString()}</td>
                                <td className="p-2 text-right text-orange-300">₹{rmPerM3.toFixed(2)}</td>
                                <td className="p-2 text-right text-blue-300">₹{tmPerM3.toFixed(2)}</td>
                                <td className="p-2 text-right text-purple-300">₹{prodPerM3.toFixed(2)}</td>
                                <td className="p-2 text-right text-red-300 font-bold">₹{totalCostPerM3.toFixed(2)}</td>
                                <td className="p-2 text-right text-green-300">₹{revenuePerM3.toFixed(2)}</td>
                                <td className={`p-2 text-right font-bold ${ebitdaPerM3 >= 0 ? 'text-green-400' : 'text-red-400'}`}>
                                    ₹{ebitdaPerM3.toFixed(2)}
                                </td>
                            </tr>
                        );
                    })}
                </tbody>
            </table>
        </div>
    );
};

// Helper Component for Leaderboard Table
const LeaderboardTable = ({ data }: { data: any[] }) => {
    if (!data || data.length === 0) return <div className="text-gray-500 italic p-4">No cumulative data available.</div>;

    return (
        <div className="overflow-x-auto">
            <table className="w-full text-left text-sm text-gray-300">
                <thead className="bg-gray-700/50 text-xs uppercase font-bold text-gray-400">
                    <tr>
                        <th className="p-3">Rank</th>
                        <th className="p-3">Team</th>
                        <th className="p-3 text-right">Total Game EBITDA</th>
                        <th className="p-3 text-right">Current Q EBITDA</th>
                    </tr>
                </thead>
                <tbody className="divide-y divide-gray-700">
                    {data.map((row, i) => (
                        <tr key={i} className={`hover:bg-gray-700/30 transition-colors ${i === 0 ? 'bg-yellow-900/10' : ''}`}>
                            <td className="p-3 font-bold text-white">#{i + 1}</td>
                            <td className="p-3 font-bold text-white">
                                {row.teamName} <span className="text-gray-500 text-xs font-normal">({row.teamId})</span>
                            </td>
                            <td className={`p-3 text-right font-bold text-lg ${row.totalGameEbitdaPaise >= 0 ? 'text-green-400' : 'text-red-400'}`}>
                                ₹{(row.totalGameEbitdaPaise / 100).toLocaleString()}
                            </td>
                            <td className="p-3 text-right text-gray-400">
                                ₹{(row.quarterEbitdaPaise / 100).toLocaleString()}
                            </td>
                        </tr>
                    ))}
                </tbody>
            </table>
        </div>
    );
};

export default ControllerDashboard;
