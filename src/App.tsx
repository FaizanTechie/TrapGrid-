import { useEffect, useMemo, useState } from 'react'
import type { FormEvent } from 'react'
import type { Session } from '@supabase/supabase-js'
import { configured, gameAction, supabase } from './lib/supabase'
import type { PublicState } from './lib/supabase'

type AuthMode = 'signin' | 'signup'

function App() {
  const [session, setSession] = useState<Session | null>(null)
  const [authMode, setAuthMode] = useState<AuthMode | null>(null)
  const [isBusy, setIsBusy] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [username, setUsername] = useState('')
  const [email, setEmail] = useState('')
  const [password, setPassword] = useState('')
  const [joinCode, setJoinCode] = useState('')
  const [state, setState] = useState<PublicState | null>(null)
  const [traps, setTraps] = useState<number[]>([])
  const [roomLoading, setRoomLoading] = useState(false)

  useEffect(() => {
    if (!supabase) return
    supabase.auth.getSession().then(({ data }) => setSession(data.session))
    const { data: { subscription } } = supabase.auth.onAuthStateChange((_event, next) => setSession(next))
    return () => subscription.unsubscribe()
  }, [])

  useEffect(() => {
    const cached = localStorage.getItem('trapgrid:room')
    if (!cached) return
    try { setState(JSON.parse(cached) as PublicState) } catch { localStorage.removeItem('trapgrid:room') }
  }, [])

  useEffect(() => {
    if (!session || !state || !supabase) return
    let live = true
    const channel = supabase.channel(`match:${state.matchId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'game_public', filter: `match_id=eq.${state.matchId}` }, payload => {
        const next = (payload.new as { state?: PublicState }).state
        if (next && live) setState(next)
      }).subscribe()
    gameAction('state', { matchId: state.matchId }).then(result => {
      if (live && result.state) setState(result.state)
    }).catch(e => { if (live) setError(e.message) })
    return () => { live = false; supabase.removeChannel(channel) }
  }, [session, state?.matchId])

  useEffect(() => {
    if (state) localStorage.setItem('trapgrid:room', JSON.stringify(state))
    else localStorage.removeItem('trapgrid:room')
  }, [state])

  useEffect(() => {
    if (!state?.rematchId || !session) return
    gameAction('state', { matchId: state.rematchId }).then(result => { if (result.state) setState(result.state) }).catch(() => {})
  }, [state?.rematchId, session])

  const me = useMemo(() => state?.players.find(player => player.id === session?.user.id), [state, session])
  const opponent = useMemo(() => state?.players.find(player => player.id !== session?.user.id), [state, session])
  const myTurn = state?.status === 'active' && state.currentTurn === session?.user.id
  const safeName = (value: string) => value.trim().replace(/\s+/g, ' ').slice(0, 18)

  async function run(action: string, payload: Record<string, unknown> = {}) {
    setIsBusy(true); setError(''); setNotice('')
    try {
      const result = await gameAction(action, payload)
      if (result.state) setState(result.state)
      if (result.username) setUsername(result.username)
      if (result.message) setNotice(result.message)
      return result
    } catch (e) { setError(e instanceof Error ? e.message : 'Something went wrong.') }
    finally { setIsBusy(false) }
    return undefined
  }

  async function authSubmit(event: FormEvent) {
    event.preventDefault(); setIsBusy(true); setError(''); setNotice('')
    if (!supabase) return
    try {
      if (authMode === 'signup') {
        const name = safeName(username)
        if (name.length < 2) throw new Error('Choose a username with at least 2 characters.')
        const { data, error: authError } = await supabase.auth.signUp({ email, password, options: { data: { username: name } } })
        if (authError) throw authError
        if (!data.session) { setNotice('Check your email to confirm your account, then sign in.'); setAuthMode(null); return }
        setSession(data.session); await gameAction('set_profile', { username: name }); setUsername(name); setAuthMode(null)
      } else {
        const { data, error: authError } = await supabase.auth.signInWithPassword({ email, password })
        if (authError) throw authError
        setSession(data.session); setAuthMode(null)
        const result = await gameAction('profile')
        if (result.username) setUsername(result.username)
      }
    } catch (e) { setError(e instanceof Error ? e.message : 'Authentication failed.') }
    finally { setIsBusy(false) }
  }

  async function createRoom() { const result = await run('create'); if (result?.state) setState(result.state) }
  async function joinRoom(event: FormEvent) { event.preventDefault(); await run('join', { code: joinCode.trim().toUpperCase() }) }
  async function leaveRoom() { setState(null); setTraps([]); setError('') }

  async function chooseCell(cell: number) {
    if (!state || !session || isBusy) return
    setError('')
    if (state.status === 'placing' && me && !me.trapsPlaced) {
      setTraps(current => current.includes(cell) ? current.filter(item => item !== cell) : current.length < 2 ? [...current, cell] : current)
      return
    }
    if (myTurn && !state.moves.some(move => move.cell === cell)) await run('move', { matchId: state.matchId, cell })
  }

  async function submitTraps() {
    if (traps.length !== 2 || !state) return
    const result = await run('place_traps', { matchId: state.matchId, cells: traps })
    if (result) setTraps([])
  }

  async function copyCode() {
    if (!state) return
    await navigator.clipboard?.writeText(state.code).catch(() => {})
    setNotice('Room code copied to clipboard.')
  }

  const howTo = <div className="rules-grid">
    <div><span className="rule-num">01</span><h3>Plant your traps</h3><p>Hide two traps across the grid. Your opponent won’t know where they are until it’s too late.</p></div>
    <div><span className="rule-num">02</span><h3>Pick a square</h3><p>Take turns claiming one unclaimed square. Safe picks build your territory. Traps cost a life.</p></div>
    <div><span className="rule-num">03</span><h3>Outplay them</h3><p>Claim seven squares to win. Lose both lives and the game is over. Most territory wins if the grid runs dry.</p></div>
  </div>

  return <main className="app-shell">
    <header className="topbar"><button className="brand" onClick={() => state && setState(null)} aria-label="TrapGrid home"><span className="brand-mark"><i/><i/><i/><i/></span><span>TRAP<span className="brand-accent">GRID</span></span></button><div className="top-actions"><span className="online-dot"/><span className="online-label">LIVE MATCHES</span>{session ? <><span className="user-pill"><span className="avatar">{(username || session.user.email || 'P')[0].toUpperCase()}</span>{username || session.user.email}</span><button className="text-button" onClick={async () => { await supabase?.auth.signOut(); setState(null); setSession(null) }}>Sign out</button></> : <button className="text-button" onClick={() => setAuthMode('signin')}>Sign in</button>}</div></header>

    {!state ? <>
      <section className="hero">
        <div className="hero-copy"><div className="eyebrow"><span className="eyebrow-line"/> A TWO-PLAYER GAME OF NERVE</div><h1>Trust no<br/><em>square.</em></h1><p className="hero-desc">Twenty-five squares. Two hidden traps. One chance to outthink your opponent.</p><div className="hero-actions"><button className="primary-button" onClick={() => session ? createRoom() : setAuthMode('signup')} disabled={isBusy}><span>◈</span> Play online <span className="button-arrow">↗</span></button><button className="secondary-button" onClick={() => session ? createRoom() : setAuthMode('signup')} disabled={isBusy}>Create room <span>＋</span></button></div><div className="hero-meta"><span><b>02</b> PLAYERS</span><span className="meta-sep"/><span><b>05×05</b> GRID</span><span className="meta-sep"/><span><b>~5</b> MINUTES</span></div></div>
        <div className="hero-visual"><div className="visual-glow"/><div className="visual-corner corner-a"/><div className="visual-corner corner-b"/><div className="visual-board" aria-hidden="true">{Array.from({length:25},(_,i)=><div key={i} className={`visual-cell ${[2,6,12,18,22].includes(i)?'cell-owned':''} ${[6,18].includes(i)?'cell-trap':''} ${i===12?'cell-focus':''}`}>{[6,18].includes(i)?<span className="trap-glyph">✳</span>:i===12?<span className="focus-glyph">＋</span>:null}</div>)}</div><div className="visual-label label-top"><span className="mini-dot mint"/> PLAYER 01 <span className="label-line"/></div><div className="visual-label label-bottom"><span className="mini-dot coral"/> PLAYER 02 <span className="label-line"/></div><div className="visual-caption">THE BOARD IS NEVER WHAT IT SEEMS.</div></div>
      </section>
      <section className="action-panel"><div className="panel-heading"><div><span className="section-kicker">GET IN THE GAME</span><h2>Ready when you are.</h2></div><span className="panel-status"><span className="online-dot"/> 2 PLAYERS NEEDED</span></div><div className="room-actions"><button className="action-card create-card" onClick={() => session ? createRoom() : setAuthMode('signup')} disabled={isBusy}><span className="card-icon">⌘</span><span><b>Create a room</b><small>Start a match and invite a friend</small></span><span className="card-arrow">↗</span></button><form className="action-card join-card" onSubmit={joinRoom}><span className="card-icon join-icon">#</span><span className="join-input-wrap"><b>Join with a code</b><input value={joinCode} onChange={e=>setJoinCode(e.target.value.toUpperCase().slice(0,6))} placeholder="ENTER CODE" maxLength={6} aria-label="Room code"/></span><button className="join-arrow" type="submit" disabled={isBusy||joinCode.length<6}>→</button></form></div>{!session&&<p className="auth-note">You’ll need an account to play. <button onClick={()=>setAuthMode('signin')}>Already have one? Sign in</button></p>}</section>
      <section className="how-section"><div className="section-heading"><span className="section-kicker">THE RULES ARE SIMPLE</span><span className="section-number">01 — 03</span></div><h2>Think ahead.<br/><span>Hope they don’t.</span></h2>{howTo}</section>
      <footer><span className="footer-brand">TRAP<span>GRID</span></span><span>PLAY YOUR HAND. NOT THEIRS.</span><span>© 2026 TRAPGRID</span></footer>
    </> : <section className="game-view">
      <div className="game-head"><button className="back-button" onClick={leaveRoom}>← <span>Back</span></button><div className="room-code"><span>ROOM</span><b>{state.code}</b><button onClick={copyCode} aria-label="Copy room code">▢</button></div><div className="live-badge"><span className="online-dot"/> LIVE</div></div>
      <div className="game-layout"><aside className="player-panel"><div className={`player-card ${state.currentTurn===me?.id?'is-turn':''}`}><div className="player-label"><span className="mini-dot mint"/> YOU <span className="turn-tag">{state.currentTurn===me?.id?'YOUR TURN':''}</span></div><div className="player-name">{me?.username||username||'You'}</div><div className="stat-row"><div><b>{me?.territory??0}</b><span>TERRITORY</span></div><div><b className="life-count">{'♥'.repeat(me?.lives??0)}<i>{'♡'.repeat(2-(me?.lives??0))}</i></b><span>LIVES</span></div></div><div className="target-track"><span style={{width:`${Math.min(100,(me?.territory??0)/7*100)}%`}}/></div><div className="target-label"><span>WIN TARGET</span><b>7 squares</b></div></div>
        <div className={`player-card opponent-card ${state.currentTurn===opponent?.id?'is-turn':''}`}><div className="player-label"><span className="mini-dot coral"/> OPPONENT <span className="turn-tag">{state.currentTurn===opponent?.id?'THEIR TURN':''}</span></div><div className="player-name">{opponent?.username||'Waiting…'}</div><div className="stat-row"><div><b>{opponent?.territory??0}</b><span>TERRITORY</span></div><div><b className="life-count">{'♥'.repeat(opponent?.lives??0)}<i>{'♡'.repeat(2-(opponent?.lives??0))}</i></b><span>LIVES</span></div></div><div className="target-track coral-track"><span style={{width:`${Math.min(100,(opponent?.territory??0)/7*100)}%`}}/></div><div className="target-label"><span>WIN TARGET</span><b>7 squares</b></div></div>
        <div className="round-note"><span>◉</span><div><b>PLAY IT SMART</b><p>Every square tells a story.<br/>Make yours count.</p></div></div></aside>
        <div className="board-column"><div className="board-status"><span>{state.status==='waiting'?'WAITING FOR OPPONENT':state.status==='placing'?(me?.trapsPlaced?'WAITING FOR TRAPS':'PLACE YOUR TRAPS'):state.status==='completed'?'MATCH COMPLETE':myTurn?'YOUR MOVE':'OPPONENT’S MOVE'}</span><span className="board-step">{state.status==='placing'?'PHASE 01 / 02':`TURN ${state.moves.length+1}`}</span></div><div className="game-board" role="grid" aria-label="TrapGrid game board">{Array.from({length:25},(_,idx)=>{const cell=idx+1;const move=state.moves.find(item=>item.cell===cell);const selected=traps.includes(cell);const canPick=(state.status==='placing'&&me&&!me.trapsPlaced)||Boolean(myTurn&&!move);return <button key={cell} role="gridcell" disabled={!canPick||isBusy} onClick={()=>chooseCell(cell)} className={`game-cell ${move?'claimed':''} ${move?.playerId===session?.user.id?'mine':''} ${move?.kind==='trap'?'hit-trap':''} ${selected?'selected-trap':''} ${canPick?'available':''}`} aria-label={`Square ${cell}${move?`, ${move.kind} claimed`:''}`}>{move?move.kind==='trap'?<span className="hit-mark">✳</span>:<span className="claim-mark">{move.playerId===session?.user.id?'×':'•'}</span>:selected?<span className="trap-glyph">✳</span>:<span className="cell-index">{String(cell).padStart(2,'0')}</span>}</button>})}</div><div className="board-legend"><span><i className="legend-dot mint"/> YOUR CLAIM</span><span><i className="legend-dot coral"/> THEIR CLAIM</span><span><i className="legend-trap">✳</i> TRAP TRIGGERED</span></div>
          {state.status==='waiting'&&<div className="phase-box"><b>YOUR ROOM IS READY</b><p>Send your friend the room code to join the match.</p><button className="primary-button compact" onClick={copyCode}>Copy room code ↗</button></div>}
          {state.status==='placing'&&me&&!me.trapsPlaced&&<div className="phase-box"><b>PLACE TWO HIDDEN TRAPS <span>{traps.length}/2</span></b><p>Select two squares. Your opponent won’t see them.</p><button className="primary-button compact" disabled={traps.length!==2||isBusy} onClick={submitTraps}>Lock in traps ↗</button></div>}
          {state.status==='placing'&&me?.trapsPlaced&&<div className="phase-box"><b>TRAPS LOCKED IN</b><p>Waiting for your opponent to place their traps…</p></div>}
          {state.status==='active'&&<div className={`turn-banner ${myTurn?'your-turn':''}`}><span className="turn-icon">{myTurn?'◈':'◌'}</span><div><b>{myTurn?'YOUR TURN':'THEIR TURN'}</b><span>{myTurn?'Choose a square to claim.':'Your opponent is thinking…'}</span></div></div>}
          {state.status==='completed'&&<div className="phase-box game-over"><span className="section-kicker">MATCH COMPLETE</span><h2>{state.winnerId===session?.user.id?'You outplayed them.':state.winnerId?'They got you.':'A perfect deadlock.'}</h2><p>{state.winnerId===session?.user.id?'The grid is yours. Nice work.':state.winnerId?'Better luck on the rematch.':'Neither player could break the tie.'}</p><button className="primary-button compact" disabled={isBusy} onClick={()=>run('rematch',{matchId:state.matchId})}>Play again <span>↗</span></button></div>}
        </div>
      </div>
    </section>}
    {notice&&<div className="toast success-toast" role="status">{notice}<button onClick={()=>setNotice('')}>×</button></div>}{error&&<div className="toast error-toast" role="alert">{error}<button onClick={()=>setError('')}>×</button></div>}
    {!configured&&<div className="config-banner">Add <code>VITE_SUPABASE_URL</code> and <code>VITE_SUPABASE_ANON_KEY</code> in Vercel to enable online play.</div>}
    {authMode&&<div className="modal-scrim" onClick={()=>setAuthMode(null)}><form className="auth-modal" onSubmit={authSubmit} onClick={e=>e.stopPropagation()}><button type="button" className="modal-close" onClick={()=>setAuthMode(null)}>×</button><span className="section-kicker">{authMode==='signup'?'MAKE YOUR MOVE':'WELCOME BACK'}</span><h2>{authMode==='signup'?'Join the grid.':'Your next move.'}</h2><p className="modal-copy">{authMode==='signup'?'Create an account to save your identity and play online.':'Sign in to return to your match.'}</p>{authMode==='signup'&&<label>Username<input value={username} onChange={e=>setUsername(e.target.value)} required minLength={2} maxLength={18} placeholder="Your handle"/></label>}<label>Email<input type="email" value={email} onChange={e=>setEmail(e.target.value)} required placeholder="you@example.com"/></label><label>Password<input type="password" value={password} onChange={e=>setPassword(e.target.value)} required minLength={8} placeholder="At least 8 characters"/></label><button className="primary-button modal-submit" disabled={isBusy}>{isBusy?'Please wait…':authMode==='signup'?'Create account ↗':'Sign in ↗'}</button><div className="switch-auth">{authMode==='signup'?'Already have an account?':'New to TrapGrid?'} <button type="button" onClick={()=>{setAuthMode(authMode==='signup'?'signin':'signup');setError('')}}>{authMode==='signup'?'Sign in':'Create account'}</button></div></form></div>}
  </main>
}

export default App

