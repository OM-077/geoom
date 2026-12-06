export const dynamic = 'force-dynamic'

// ============================================
// NAP MANUAL TOGGLE API
// Lets users mark platforms as "I'm listed here"
// Sets platform_listed + platform_consistent flags
// Triggers re-score on next audit
// ============================================

import { NextRequest, NextResponse } from 'next/server'
import { createRouteHandlerClient } from '@supabase/auth-helpers-nextjs'
import { cookies } from 'next/headers'
import { getSupabaseAdmin } from '@/lib/supabase'

const ALLOWED_PLATFORMS = ['google', 'foursquare', 'yelp', 'bing', 'apple', 'bbb', 'angi', 'homeadvisor']

export async function GET(req: NextRequest) {
  try {
    const supabase = createRouteHandlerClient({ cookies })
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const { data: business } = await supabase
      .from('businesses')
      .select('id')
      .eq('user_id', session.user.id)
      .single()

    if (!business) return NextResponse.json({ error: 'No business' }, { status: 404 })

    const admin = getSupabaseAdmin()
    const { data: scan } = await admin
      .from('nap_scans')
      .select('*')
      .eq('business_id', business.id)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    const platforms: Record<string, { listed: boolean; consistent: boolean }> = {}
    for (const p of ALLOWED_PLATFORMS) {
      platforms[p] = {
        listed: scan ? !!(scan as Record<string, unknown>)[`${p}_listed`] : false,
        consistent: scan ? !!(scan as Record<string, unknown>)[`${p}_consistent`] : false
      }
    }

    return NextResponse.json({ success: true, platforms })
  } catch (error) {
    return NextResponse.json({ error: 'Failed' }, { status: 500 })
  }
}

export async function POST(req: NextRequest) {
  try {
    const supabase = createRouteHandlerClient({ cookies })
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const { data: business } = await supabase
      .from('businesses')
      .select('id')
      .eq('user_id', session.user.id)
      .single()

    if (!business) return NextResponse.json({ error: 'No business' }, { status: 404 })

    const body = await req.json() as {
      platform: string
      listed: boolean
      consistent?: boolean
    }

    if (!ALLOWED_PLATFORMS.includes(body.platform)) {
      return NextResponse.json({ error: 'Invalid platform' }, { status: 400 })
    }

    const admin = getSupabaseAdmin()

    // Get existing scan or create new one
    const { data: existing } = await admin
      .from('nap_scans')
      .select('id')
      .eq('business_id', business.id)
      .order('created_at', { ascending: false })
      .limit(1)
      .maybeSingle()

    const updateData: Record<string, unknown> = {
      [`${body.platform}_listed`]: body.listed,
      [`${body.platform}_consistent`]: body.consistent ?? body.listed
    }

    if (existing?.id) {
      await admin
        .from('nap_scans')
        .update(updateData)
        .eq('id', existing.id)
    } else {
      await admin
        .from('nap_scans')
        .insert({ business_id: business.id, ...updateData })
    }

    return NextResponse.json({ success: true })
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
