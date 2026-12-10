export const dynamic = 'force-dynamic'

import { NextRequest, NextResponse } from 'next/server'
import { getSupabaseAdmin } from '@/lib/supabase'
import { verifyToken } from '@/lib/crypto'

async function suppress(req: NextRequest): Promise<boolean> {
  const sp = new URL(req.url).searchParams
  const b = sp.get('b') || ''
  const e = (sp.get('e') || '').toLowerCase()
  const t = sp.get('t') || ''
  if (!b || !e || !t || !verifyToken(`${b}:${e}`, t)) return false

  const admin = getSupabaseAdmin()
  await admin
    .from('email_suppressions')
    .upsert({ business_id: b, email: e }, { onConflict: 'business_id,email' })
  return true
}

// Link click in the email
export async function GET(req: NextRequest) {
  const ok = await suppress(req)
  const html = `<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1">
<body style="font-family:Arial,sans-serif;max-width:420px;margin:15vh auto;padding:0 24px;text-align:center;color:#111">
<h2>${ok ? "You're unsubscribed" : 'Link not valid'}</h2>
<p>${ok ? 'You will not receive any more review requests from this business.' : 'This unsubscribe link is invalid or expired.'}</p></body>`
  return new NextResponse(html, { status: ok ? 200 : 400, headers: { 'Content-Type': 'text/html; charset=utf-8' } })
}

// One-click unsubscribe (mail clients send POST per RFC 8058)
export async function POST(req: NextRequest) {
  const ok = await suppress(req)
  return NextResponse.json({ success: ok }, { status: ok ? 200 : 400 })
}
