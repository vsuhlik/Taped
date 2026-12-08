import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import * as webPushModule from 'npm:web-push@3.6.7'
import { createClient } from 'npm:@supabase/supabase-js'
import { isInQuietHours, notificationForUpdate } from './notifications.ts'

const VAPID_PUBLIC_KEY = Deno.env.get('VAPID_PUBLIC_KEY')!
const VAPID_PRIVATE_KEY = Deno.env.get('VAPID_PRIVATE_KEY')!
const VAPID_SUBJECT = Deno.env.get('VAPID_SUBJECT')!
const WEBHOOK_SECRET = Deno.env.get('WEBHOOK_SECRET')!

// Supabase's edge bundle can expose this CommonJS package as named exports.
const webpush = webPushModule.default ?? webPushModule
webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY)

type PushSubRow = {
  id: string
  subscription: Parameters<typeof webpush.sendNotification>[0]
}

serve(async (req) => {
  try {
    // Reject anything that does not include our shared secret header
    const incomingSecret = req.headers.get('x-webhook-secret')
    if (!WEBHOOK_SECRET || incomingSecret !== WEBHOOK_SECRET) {
      return new Response('Unauthorized', { status: 401 })
    }

    const payload = await req.json()

    if (payload.type !== 'UPDATE' || payload.table !== 'shared_status') {
      return new Response('Not a shared_status update', { status: 200 })
    }

    const now = new Date()
    const notification = notificationForUpdate(payload.old_record, payload.record, now)
    if (!notification) {
      return Response.json({ success: true, skipped: true })
    }
    const { notifyRole, title, body } = notification

    // Admin client (service role, bypasses RLS) so we can read all profiles
    const supabaseUrl = Deno.env.get('SUPABASE_URL')!
    const supabaseServiceRoleKey = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
    const supabaseAdmin = createClient(supabaseUrl, supabaseServiceRoleKey)

    const { data: recipient, error: profileError } = await supabaseAdmin
      .from('profiles')
      .select('id, quiet_hours_start, quiet_hours_end, quiet_hours_tz')
      .eq('role', notifyRole)
      .maybeSingle()

    if (profileError) throw profileError
    if (!recipient || (notifyRole === 'wife' && isInQuietHours(
      recipient.quiet_hours_start, recipient.quiet_hours_end, recipient.quiet_hours_tz, now,
    ))) {
      return Response.json({ success: true, skipped: true })
    }

    const { data: subs, error: subsError } = await supabaseAdmin
      .from('push_subscriptions')
      .select('id, subscription')
      .eq('user_id', recipient.id)

    if (subsError) throw subsError
    const targets = (subs ?? []) as PushSubRow[]

    const expiredIds: string[] = []
    let sent = 0
    let failed = 0
    const pushPayload = JSON.stringify({ title, body, url: '/' })
    await Promise.all(
      targets.map(async (sub) => {
        try {
          await webpush.sendNotification(sub.subscription, pushPayload)
          sent++
        } catch (err) {
          const status = (err as { statusCode?: number })?.statusCode
          if (status === 404 || status === 410) {
            expiredIds.push(sub.id)
          } else {
            failed++
            console.error('Status push delivery failed', status ?? 'no HTTP status')
          }
        }
      }),
    )

    if (expiredIds.length > 0) {
      const { error } = await supabaseAdmin.from('push_subscriptions').delete().in('id', expiredIds)
      if (error) throw error
    }

    return Response.json({ success: failed === 0, sent, failed, cleaned: expiredIds.length })
  } catch (err) {
    console.error(err)
    return new Response(
      JSON.stringify({ error: err instanceof Error ? err.message : 'Unknown error' }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    )
  }
})
