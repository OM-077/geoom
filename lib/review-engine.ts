import { supabaseAdmin } from './supabase'
import { generateWithFailover, safeParseJSON } from './llm-failover'
import { getTradeLabel } from './utils'
import { signToken } from './crypto'

// ---- Email sender (Resend) — CAN-SPAM compliant ----
function esc(v: string): string {
  return v.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

async function sendReviewRequestEmail(params: {
  toEmail: string
  toName: string
  subject: string
  body: string
  businessName: string
  businessId: string
  businessEmail?: string
  postalAddress: string
  reviewLink: string
}): Promise<boolean> {
  const RESEND_KEY = process.env.RESEND_API_KEY
  if (!RESEND_KEY) {
    console.log(`[Review Email] RESEND_API_KEY missing, not sent to ${params.toEmail}`)
    return false
  }

  const appUrl = process.env.NEXT_PUBLIC_APP_URL || 'https://www.geoom.site'
  const unsubQuery = `b=${encodeURIComponent(params.businessId)}&e=${encodeURIComponent(params.toEmail.toLowerCase())}&t=${signToken(params.businessId + ':' + params.toEmail.toLowerCase())}`
  const unsubUrl = `${appUrl}/api/unsubscribe?${unsubQuery}`

  const safeName = params.businessName.replace(/[<>"\r\n]/g, '').slice(0, 60)
  const bodyText = params.body.replace('[REVIEW_LINK]', '').trim()

  const html = `
    <div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px">
      <p style="font-size:16px;color:#111;line-height:1.6">${esc(bodyText).replace(/\n/g, '<br>')}</p>
      <a href="${esc(params.reviewLink)}" style="display:inline-block;margin-top:16px;padding:12px 24px;background:#f59e0b;color:#000;text-decoration:none;border-radius:8px;font-weight:700;font-size:15px">
        Share your feedback on Google
      </a>
      <p style="margin-top:28px;font-size:12px;color:#777;line-height:1.5">
        ${esc(safeName)} &middot; ${esc(params.postalAddress)}<br>
        You received this because you recently used our services.
        <a href="${unsubUrl}" style="color:#777">Unsubscribe</a>
      </p>
    </div>
  `

  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${RESEND_KEY}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: `${safeName} via Geoom <reviews@geoom.site>`,
      ...(params.businessEmail ? { reply_to: params.businessEmail } : {}),
      to: [params.toEmail],
      subject: params.subject,
      html,
      headers: {
        'List-Unsubscribe': `<${unsubUrl}>`,
        'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click'
      }
    })
  })
  if (!res.ok) {
    console.error('Resend error:', res.status, await res.text())
    return false
  }
  return true
}

// ============================================
// REVIEW ENGINE
// SMS generated after every completed job
// AI writes personalized per customer, per job
// Review velocity = direct AI citation driver
// Keyword coaching = trade + city in reviews
// More relevant reviews = higher AI market share
// ============================================

export async function getReviewVelocity(businessId: string): Promise<{
  total: number
  byPlatform: Record<string, { count: number; avgRating: number }>
  weeklyVelocity: number
  targetVelocity: number
  velocityStatus: 'good' | 'slow' | 'critical'
  unanswered: number
  recentReviews: Array<{
    id: string
    platform: string
    reviewer_name: string
    rating: number
    review_text: string
    responded: boolean
    created_at: string
  }>
}> {
  const { data: reviews } = await supabaseAdmin
    .from('reviews')
    .select('*')
    .eq('business_id', businessId)
    .order('created_at', { ascending: false })

  if (!reviews || reviews.length === 0) {
    return {
      total: 0,
      byPlatform: {},
      weeklyVelocity: 0,
      targetVelocity: 5,
      velocityStatus: 'critical',
      unanswered: 0,
      recentReviews: []
    }
  }

  const oneWeekAgo = new Date()
  oneWeekAgo.setDate(oneWeekAgo.getDate() - 7)
  const weeklyVelocity = reviews.filter(r =>
    new Date(r.created_at) > oneWeekAgo
  ).length

  const byPlatform: Record<string, { count: number; avgRating: number }> = {}
  for (const review of reviews) {
    if (!byPlatform[review.platform]) {
      byPlatform[review.platform] = { count: 0, avgRating: 0 }
    }
    byPlatform[review.platform].count++
    byPlatform[review.platform].avgRating += review.rating || 0
  }
  for (const platform of Object.keys(byPlatform)) {
    byPlatform[platform].avgRating = Math.round(
      (byPlatform[platform].avgRating / byPlatform[platform].count) * 10
    ) / 10
  }

  const targetVelocity = 5
  const velocityStatus = weeklyVelocity >= targetVelocity ? 'good'
    : weeklyVelocity >= 2 ? 'slow' : 'critical'

  const unanswered = reviews.filter(r => !r.responded && r.review_text).length

  return {
    total: reviews.length,
    byPlatform,
    weeklyVelocity,
    targetVelocity,
    velocityStatus,
    unanswered,
    recentReviews: reviews.slice(0, 10)
  }
}

export async function generateReviewRequest(params: {
  businessId: string
  businessName: string
  trade: string
  customerName: string
  customerPhone: string
  customerEmail?: string
  jobType: string
  jobCity: string
  jobId?: string
}): Promise<{
  smsText: string
  emailSubject: string
  emailText: string
}> {
  const firstName = params.customerName.split(' ')[0] || 'there'
  const tradeLabel = getTradeLabel(params.trade)

  const prompt = `Write a personalized review request SMS and email for a home service contractor.

Business: ${params.businessName}
Trade: ${tradeLabel}
Customer first name: ${firstName}
Job completed: ${params.jobType} in ${params.jobCity}

CRITICAL RULES:
- SMS must be under 160 characters
- Sound like the contractor texted this personally — not automated
- Ask the customer to mention the specific service AND city in their review
- This is important because AI search engines prioritize reviews mentioning the trade and location
- Do not use exclamation marks more than once
- End SMS with [REVIEW_LINK] placeholder
- Email: 3 sentences max, genuine not corporate
- Ask for an HONEST review. NEVER write 'if you were happy', 'if we did a great job', or anything implying only positive reviews are wanted (Google review-gating policy)

Return as JSON:
{
  "sms": "...",
  "emailSubject": "...",
  "emailBody": "..."
}`

  const fallback = {
    sms: `Hi ${firstName}, thanks for choosing ${params.businessName} for your ${params.jobType} in ${params.jobCity}. We'd value your honest feedback. A quick Google review mentioning the service and ${params.jobCity} helps other homeowners: [REVIEW_LINK]`,
    emailSubject: `How did we do, ${firstName}?`,
    emailBody: `Hi ${firstName}, thank you for trusting ${params.businessName} with your ${params.jobType} in ${params.jobCity}. If you have a moment, we'd value your honest feedback on Google. Mentioning the service and ${params.jobCity} helps other homeowners. Here is the link: [REVIEW_LINK]`
  }

  const { content } = await generateWithFailover({
    prompt,
    maxTokens: 400,
    temperature: 0.8,
    fallbackTemplate: JSON.stringify(fallback)
  })

  const parsed = safeParseJSON<typeof fallback>(content, fallback)

  const result = {
    smsText: parsed.sms || fallback.sms,
    emailSubject: parsed.emailSubject || fallback.emailSubject,
    emailText: parsed.emailBody || fallback.emailBody
  }

  // Save request to DB
  await supabaseAdmin.from('review_requests').insert({
    business_id: params.businessId,
    customer_name: params.customerName,
    customer_phone: params.customerPhone,
    customer_email: params.customerEmail || null,
    job_type: params.jobType,
    job_city: params.jobCity,
    job_id: params.jobId || null,
    sms_text: result.smsText,
    email_text: `${result.emailSubject}\n\n${result.emailText}`,
    sent: false
  })

  // Auto-send email only when compliant: real review link, postal address,
  // not unsubscribed, and not emailed in the last 30 days.
  if (params.customerEmail) {
    try {
      const email = params.customerEmail.toLowerCase()
      const { data: biz } = await supabaseAdmin
        .from('businesses')
        .select('google_review_url, email, address, city, state, zip')
        .eq('id', params.businessId)
        .single()

      const reviewLink = (biz?.google_review_url as string | null) || ''
      const postalAddress = [biz?.address, biz?.city, [biz?.state, biz?.zip].filter(Boolean).join(' ')]
        .filter(Boolean).join(', ')

      const { data: suppressed } = await supabaseAdmin
        .from('email_suppressions')
        .select('id')
        .eq('business_id', params.businessId)
        .eq('email', email)
        .maybeSingle()

      const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000).toISOString()
      const { data: recent } = await supabaseAdmin
        .from('review_requests')
        .select('id')
        .eq('business_id', params.businessId)
        .eq('customer_email', params.customerEmail)
        .eq('sent', true)
        .gte('sent_at', since)
        .limit(1)

      if (!reviewLink) {
        console.log('Review email skipped: business has no google_review_url set')
      } else if (!biz?.address) {
        console.log('Review email skipped: business has no postal address (CAN-SPAM)')
      } else if (suppressed) {
        console.log('Review email skipped: recipient unsubscribed')
      } else if (recent?.length) {
        console.log('Review email skipped: already emailed within 30 days')
      } else {
        const sent = await sendReviewRequestEmail({
          toEmail: params.customerEmail,
          toName: params.customerName,
          subject: result.emailSubject,
          body: result.emailText,
          businessName: params.businessName,
          businessId: params.businessId,
          businessEmail: (biz?.email as string | null) || undefined,
          postalAddress,
          reviewLink
        })
        if (sent) {
          await supabaseAdmin
            .from('review_requests')
            .update({ sent: true, sent_at: new Date().toISOString() })
            .eq('business_id', params.businessId)
            .eq('customer_email', params.customerEmail)
            .eq('sent', false)
        }
      }
    } catch (err) {
      console.error('Review email send failed:', err)
    }
  }

  return result
}

export async function generateReviewResponse(params: {
  businessName: string
  trade: string
  reviewerName: string
  rating: number
  reviewText: string
}): Promise<{
  empathetic: string
  professional: string
  gratitude: string
}> {
  const firstName = params.reviewerName.split(' ')[0] || 'there'
  const tradeLabel = getTradeLabel(params.trade)
  const isPositive = params.rating >= 4
  const isNegative = params.rating <= 2

  const prompt = `Write 3 different Google review responses for ${params.businessName}, a ${tradeLabel} contractor.

Reviewer: ${firstName}
Rating: ${params.rating}/5 stars
Review: "${params.reviewText}"

Write 3 responses:
1. EMPATHETIC: Warm, mentions something specific from the review
2. PROFESSIONAL: Concise, confident, business-focused
3. GRATITUDE: Thank-focused, invites referrals

Rules:
- Max 3 sentences each
- Use first name: ${firstName}
- ${isNegative ? 'Apologize sincerely, offer to make it right, include a request to call' : ''}
- ${isPositive ? 'Reinforce specifically what they loved' : ''}
- Sound like a real local contractor wrote this
- Never say "we apologize for any inconvenience"
- Include trade and city naturally where possible — this helps AI search

Return as JSON:
{
  "empathetic": "...",
  "professional": "...",
  "gratitude": "..."
}`

  const fallback = {
    empathetic: `Thank you so much, ${firstName}! We really appreciate you sharing your experience — it means everything to the team here at ${params.businessName}.`,
    professional: `Thank you for your review, ${firstName}. We appreciate your business and look forward to serving you again.`,
    gratitude: `${firstName}, thank you for choosing ${params.businessName}. Your kind words help other homeowners find us — we truly appreciate it.`
  }

  const { content } = await generateWithFailover({
    prompt,
    maxTokens: 600,
    temperature: 0.8,
    fallbackTemplate: JSON.stringify(fallback)
  })

  return safeParseJSON<typeof fallback>(content, fallback)
}

export async function analyseReviewKeywords(params: {
  businessId: string
  trade: string
  city: string
}): Promise<{
  mentionsTrade: number
  mentionsCity: number
  totalReviews: number
  qualityScore: number
  suggestion: string
}> {
  const { data: reviews } = await supabaseAdmin
    .from('reviews')
    .select('review_text')
    .eq('business_id', params.businessId)

  if (!reviews || reviews.length === 0) {
    return {
      mentionsTrade: 0,
      mentionsCity: 0,
      totalReviews: 0,
      qualityScore: 0,
      suggestion: `Ask customers to mention "${params.trade}" and "${params.city}" in their reviews — AI engines prioritize reviews with location and trade keywords`
    }
  }

  const tradeKeywords: Record<string, string[]> = {
    hvac: ['hvac', 'ac', 'air conditioning', 'furnace', 'heating', 'cooling'],
    plumbing: ['plumb', 'pipe', 'drain', 'water heater', 'toilet'],
    electrical: ['electric', 'wiring', 'outlet', 'panel', 'circuit'],
    roofing: ['roof', 'shingle', 'gutter', 'leak'],
    cleaning: ['clean', 'spotless', 'vacuum'],
    lawn: ['lawn', 'grass', 'landscape', 'yard'],
    pest: ['pest', 'bug', 'termite', 'rodent', 'exterminator']
  }

  const keywords = tradeKeywords[params.trade.toLowerCase()] || []
  const cityLower = params.city.toLowerCase()

  let mentionsTrade = 0
  let mentionsCity = 0

  for (const review of reviews) {
    const text = (review.review_text || '').toLowerCase()
    if (keywords.some(k => text.includes(k))) mentionsTrade++
    if (text.includes(cityLower)) mentionsCity++
  }

  const qualityScore = Math.round(
    ((mentionsTrade + mentionsCity) / (reviews.length * 2)) * 100
  )

  const suggestion = qualityScore < 50
    ? `When asking for reviews, say: "Could you mention that we helped with ${params.trade} in ${params.city}? It helps homeowners find us on ChatGPT and Google." AI citation rate increases 2-3x when reviews mention your trade and city.`
    : `Your reviews mention your trade and city well — keep sending personalized review requests after every job.`

  return {
    mentionsTrade,
    mentionsCity,
    totalReviews: reviews.length,
    qualityScore,
    suggestion
  }
}
