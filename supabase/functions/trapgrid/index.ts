import { createClient } from 'npm:@supabase/supabase-js@2'

const corsHeaders = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
}

Deno.serve(async (req: Request) => {
  if (req.method === 'OPTIONS') return new Response('ok', { headers: corsHeaders })
  if (req.method !== 'POST') return respond({ error: 'Method not allowed' }, 405)
  try {
    const authHeader = req.headers.get('Authorization')
    const token = authHeader?.replace(/^Bearer\s+/i, '')
    if (!token || token === authHeader) return respond({ error: 'Sign in to play' }, 401)
    const url = Deno.env.get('SUPABASE_URL')!
    const publishableKey = Deno.env.get('SUPABASE_ANON_KEY')!
    const serviceKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    const authClient = createClient(url, publishableKey, { auth: { persistSession: false }, global: { headers: { Authorization: `Bearer ${token}` } } })
    const { data: { user }, error: authError } = await authClient.auth.getUser(token)
    if (authError || !user) return respond({ error: 'Your session has expired. Sign in again.' }, 401)
    const admin = createClient(url, serviceKey, { auth: { persistSession: false, autoRefreshToken: false } })
    const body = await req.json()
    const action = String(body.action || '')
    if (!['profile','set_profile','create','join','state','place_traps','move','rematch'].includes(action)) return respond({ error: 'Unknown game action' }, 400)
    const { data, error } = await admin.rpc('game_action', { p_action: action, p_actor: user.id, p_payload: body })
    if (error) return respond({ error: cleanError(error.message) }, 400)
    return respond(action === 'profile' || action === 'set_profile' ? data : { state: data }, 200)
  } catch (error) {
    return respond({ error: error instanceof Error ? error.message : 'Request failed' }, 400)
  }
})

function cleanError(message: string) {
  return message.replace(/^.*?ERROR:\s*/s, '').replace(/\s+CONTEXT:\s*[\s\S]*$/i, '').replace(/^game_action:\s*/i, '')
}

function respond(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status, headers: { ...corsHeaders, 'Content-Type': 'application/json' } })
}

