export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { createRouteHandlerClient } from '@supabase/auth-helpers-nextjs'
import { cookies } from 'next/headers'
import { activateSubscription, type PricingTier } from '@/lib/pricing-engine'
import { generateReferralCode } from '@/lib/referral-engine'
import { generateDriverToken } from '@/lib/driver-engine'
import { getSupabaseAdmin } from '@/lib/supabase'

export async function POST(req: NextRequest) {
  try {
    const supabase = createRouteHandlerClient({ cookies })
    const { data: { session } } = await supabase.auth.getSession()
    if (!session) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })

    const body = await req.json() as { businessId?: string; tier?: string }
    const { businessId, tier = 'pro' } = body

    if (!businessId) return NextResponse.json({ error: 'Missing businessId' }, { status: 400 })

    const admin = getSupabaseAdmin()

    // Verify this business belongs to the logged-in user
    const { data: business } = await admin
      .from('businesses')
      .select('id, user_id, subscription_status, referral_code, driver_token')
      .eq('id', businessId)
      .single()

    if (!business || business.user_id !== session.user.id) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 403 })
    }

    // Already active — don't double-activate
    if (business.subscription_status === 'active') {
      return NextResponse.json({ success: true, alreadyActive: true })
    }

    // Activate subscription
    await activateSubscription({ businessId, tier: tier as PricingTier })

    // Generate referral code + driver token if missing
    if (!business.referral_code) await generateReferralCode(businessId)
    if (!business.driver_token) await generateDriverToken(businessId)

    // Fire background audit
    fetch(`${process.env.NEXT_PUBLIC_APP_URL}/api/audit/run`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ businessId, source: 'post_payment' })
    }).catch(() => {})

    console.log(`Activated business ${businessId} on ${tier} plan via return URL`)
    return NextResponse.json({ success: true })
  } catch (error) {
    const msg = error instanceof Error ? error.message : String(error)
    console.error('Activate error:', msg)
    return NextResponse.json({ error: msg }, { status: 500 })
  }
}
