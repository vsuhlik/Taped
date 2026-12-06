import { serve } from 'https://deno.land/std@0.168.0/http/server.ts'
import webpush from 'npm:web-push'
import { createClient } from 'npm:@supabase/supabase-js'
import { isInQuietHours, notificationForUpdate } from './notifications.ts'

const VAPID_PUBLIC_KEY = Deno.env.get('VAPID_PUBLIC_KEY')!
const VAPID_PRIVATE_KEY = Deno.env.get('VAPID_PRIVATE_KEY')!
const VAPID_SUBJECT = Deno.env.get('VAPID_SUBJECT')!
const WEBHOOK_SECRET = Deno.env.get('WEBHOOK_SECRET')!

webpush.setVapidDetails(VAPID_SUBJECT, VAPID_PUBLIC_KEY, VAPID_PRIVATE_KEY)

type PushSubRow = {
  id: string
  user_id: string
  endpoint: string
  subscription: unknown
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
      .select('id, user_id, endpoint, subscription')
      .eq('user_id', recipient.id)

    if (subsError) throw subsError
    const targets = (subs ?? []) as PushSubRow[]

    // Send, and collect expired subscriptions for cleanup
    const expiredIds: string[] = []

    await Promise.all(
      targets.map((sub) =>
        webpush
          .sendNotification(sub.subscription as any, JSON.stringify({ title, body }))
          .catch((err) => {
            const status = (err as { statusCode?: number })?.statusCode
            if (status === 404 || status === 410) {
              expiredIds.push(sub.id)
            } else {
              console.error('Push failed for endpoint', sub.endpoint, err)
            }
          })
      )
    )

    if (expiredIds.length > 0) {
      await supabaseAdmin.from('push_subscriptions').delete().in('id', expiredIds)
    }

    return new Response(
      JSON.stringify({ success: true, sent: targets.length, cleaned: expiredIds.length }),
      { headers: { 'Content-Type': 'application/json' } }
    )
  } catch (err) {
    console.error(err)
    return new Response(
      JSON.stringify({ error: err instanceof Error ? err.message : 'Unknown error' }),
      { status: 500, headers: { 'Content-Type': 'application/json' } }
    )
  }
})
