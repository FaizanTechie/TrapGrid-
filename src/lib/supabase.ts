import { createClient } from '@supabase/supabase-js'

const url = import.meta.env.VITE_SUPABASE_URL as string | undefined
const key = import.meta.env.VITE_SUPABASE_ANON_KEY as string | undefined

export const configured = Boolean(url && key)
export const supabase = configured ? createClient(url!, key!, {
  auth: { persistSession: true, autoRefreshToken: true, detectSessionInUrl: true },
}) : null

export type PublicState = {
  matchId: string
  code: string
  status: 'waiting' | 'placing' | 'active' | 'completed'
  currentTurn: string | null
  winnerId: string | null
  rematchId: string | null
  board: Record<string, 'safe' | 'trap'>
  players: { id: string; username: string; seat: number; lives: number; territory: number; trapsPlaced: boolean }[]
  moves: { cell: number; kind: 'safe' | 'trap'; playerId: string }[]
}

export async function gameAction(action: string, payload: Record<string, unknown> = {}) {
  if (!supabase) throw new Error('Add your Supabase URL and publishable key to continue.')
  const { data: { session } } = await supabase.auth.getSession()
  if (!session) throw new Error('Sign in to play.')
  const response = await fetch(`${url}/functions/v1/trapgrid`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${session.access_token}`, apikey: key! },
    body: JSON.stringify({ action, ...payload }),
  })
  const body = await response.json()
  if (!response.ok) throw new Error(body.error || 'The move could not be completed.')
  return body as { state?: PublicState; username?: string; message?: string }
}

