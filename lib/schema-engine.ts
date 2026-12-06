// ============================================
// SCHEMA ENGINE
// Generates LocalBusiness + FAQ + Service JSON-LD
// Instant 15-point audit score boost for every user
// Schema = #1 on-site AI citation signal
// Sets business.schema_* columns in DB
// ============================================

import { supabaseAdmin } from './supabase'
import { generateWithFailover, safeParseJSON } from './llm-failover'
import { getTradeLabel } from './utils'

export interface SchemaPackage {
  localBusiness: Record<string, unknown>
  faq: Record<string, unknown> | null
  service: Record<string, unknown>[]
  htmlSnippet: string
  wordpressInstructions: string
  scores: {
    localBusiness: boolean
    faq: boolean
    service: boolean
  }
}

const TRADE_CATEGORIES: Record<string, string> = {
  hvac: 'HVACBusiness',
  plumbing: 'Plumber',
  electrical: 'Electrician',
  roofing: 'RoofingContractor',
  cleaning: 'HouseCleaner',
  lawn: 'LandscapeService',
  pest: 'PestControlService',
  painting: 'HousePainter',
  general: 'GeneralContractor',
  moving: 'MovingCompany',
  locksmith: 'Locksmith',
  garage: 'AutoRepair'
}

function getSchemaType(trade: string): string {
  const lower = trade.toLowerCase()
  for (const [key, type] of Object.entries(TRADE_CATEGORIES)) {
    if (lower.includes(key)) return type
  }
  return 'HomeAndConstructionBusiness'
}

export async function generateSchemaPackage(businessId: string): Promise<SchemaPackage> {
  const { data: business } = await supabaseAdmin
    .from('businesses')
    .select('*')
    .eq('id', businessId)
    .single()

  if (!business) throw new Error('Business not found')

  const tradeLabel = getTradeLabel(business.trade || 'general')
  const schemaType = getSchemaType(business.trade || 'general')
  const city = business.city || ''
  const state = business.state || ''
  const phone = business.phone || ''
  const website = business.website || ''
  const name = business.business_name

  // ---- 1. LocalBusiness Schema ----
  const localBusiness: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': [schemaType, 'LocalBusiness'],
    name,
    description: `${name} provides professional ${tradeLabel} services in ${city}, ${state} and surrounding areas.`,
    ...(phone && {
      telephone: phone,
      contactPoint: {
        '@type': 'ContactPoint',
        telephone: phone,
        contactType: 'customer service',
        areaServed: `${city}, ${state}`,
        availableLanguage: 'English'
      }
    }),
    ...(business.address && {
      address: {
        '@type': 'PostalAddress',
        streetAddress: business.address,
        addressLocality: city,
        addressRegion: state,
        postalCode: business.zip || '',
        addressCountry: 'US'
      },
      geo: business.latitude && business.longitude ? {
        '@type': 'GeoCoordinates',
        latitude: business.latitude,
        longitude: business.longitude
      } : undefined
    }),
    ...(website && { url: website }),
    areaServed: {
      '@type': 'City',
      name: city
    },
    priceRange: '$$',
    openingHoursSpecification: [
      { '@type': 'OpeningHoursSpecification', dayOfWeek: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'], opens: '07:00', closes: '18:00' },
      { '@type': 'OpeningHoursSpecification', dayOfWeek: 'Saturday', opens: '08:00', closes: '16:00' }
    ],
    hasOfferCatalog: {
      '@type': 'OfferCatalog',
      name: `${tradeLabel} Services`,
      itemListElement: generateServiceOffers(business.trade || 'general', city)
    }
  }

  // ---- 2. FAQ Schema (AI-generated, trade-specific) ----
  const faqPrompt = `Generate 5 frequently asked questions and answers for a ${tradeLabel} contractor in ${city}, ${state}.

Rules:
- Questions homeowners actually search on Google
- Answers 2-3 sentences max, helpful and specific
- Include city name naturally in 2-3 answers
- Mention trade-specific terms
- Do NOT make up pricing numbers

Return as JSON:
{
  "faqs": [
    {"question": "...", "answer": "..."},
    ...
  ]
}`

  const fallbackFaqs = getTradeDefaultFAQs(business.trade || 'general', city, name)
  const { content: faqContent } = await generateWithFailover({
    prompt: faqPrompt,
    maxTokens: 800,
    temperature: 0.6,
    fallbackTemplate: JSON.stringify({ faqs: fallbackFaqs })
  })

  const faqParsed = safeParseJSON<{ faqs: Array<{ question: string; answer: string }> }>(
    faqContent,
    { faqs: fallbackFaqs }
  )

  const faqSchema: Record<string, unknown> = {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: faqParsed.faqs.map(f => ({
      '@type': 'Question',
      name: f.question,
      acceptedAnswer: {
        '@type': 'Answer',
        text: f.answer
      }
    }))
  }

  // ---- 3. Service schemas ----
  const serviceSchemas = generateServiceOffers(business.trade || 'general', city).map(offer => ({
    '@context': 'https://schema.org',
    '@type': 'Service',
    serviceType: offer.name,
    provider: {
      '@type': schemaType,
      name,
      ...(phone && { telephone: phone })
    },
    areaServed: { '@type': 'City', name: city },
    description: offer.description
  }))

  // ---- 4. Combined HTML snippet ----
  const htmlSnippet = `<!-- Geoom Schema Markup — Add to <head> of your website -->

<script type="application/ld+json">
${JSON.stringify(localBusiness, null, 2)}
</script>

<script type="application/ld+json">
${JSON.stringify(faqSchema, null, 2)}
</script>

${serviceSchemas.slice(0, 3).map(s => `<script type="application/ld+json">
${JSON.stringify(s, null, 2)}
</script>`).join('\n\n')}`

  // ---- 5. WordPress instructions ----
  const wordpressInstructions = `To add this schema to your WordPress site:

1. Install the free plugin "Header and Footer Scripts" (search in Plugins → Add New)
2. Go to Settings → Header and Footer Scripts
3. Paste the schema code above into the <head> section
4. Click Save

If you use Rank Math or Yoast: paste each JSON-LD block into their Schema module instead.`

  // ---- Update DB flags ----
  await supabaseAdmin
    .from('businesses')
    .update({
      schema_local_business: true,
      schema_faq: true,
      schema_service: true,
      schema_generated_at: new Date().toISOString()
    })
    .eq('id', businessId)

  return {
    localBusiness,
    faq: faqSchema,
    service: serviceSchemas,
    htmlSnippet,
    wordpressInstructions,
    scores: {
      localBusiness: true,
      faq: true,
      service: true
    }
  }
}

function generateServiceOffers(trade: string, city: string): Array<{ name: string; description: string }> {
  const lower = trade.toLowerCase()

  const serviceMap: Record<string, Array<{ name: string; description: string }>> = {
    hvac: [
      { name: 'AC Repair', description: `Air conditioning repair and diagnostics in ${city}. Emergency same-day service available.` },
      { name: 'Heating System Installation', description: `Furnace and heat pump installation in ${city} and surrounding areas.` },
      { name: 'HVAC Maintenance', description: `Seasonal HVAC tune-up and maintenance service for homes in ${city}.` },
      { name: 'Ductwork Services', description: `Duct cleaning, sealing and replacement in ${city}.` }
    ],
    plumbing: [
      { name: 'Drain Cleaning', description: `Professional drain cleaning and unclogging service in ${city}.` },
      { name: 'Water Heater Repair', description: `Water heater repair and replacement in ${city}. All brands serviced.` },
      { name: 'Leak Detection', description: `Pipe leak detection and repair in ${city}. Fast response times.` },
      { name: 'Toilet Repair', description: `Toilet repair, replacement and installation in ${city}.` }
    ],
    electrical: [
      { name: 'Electrical Panel Upgrade', description: `Electrical panel replacement and upgrade in ${city}. Licensed and insured.` },
      { name: 'Outlet Installation', description: `Outlet and switch installation in ${city} homes and businesses.` },
      { name: 'Lighting Installation', description: `Indoor and outdoor lighting installation in ${city}.` },
      { name: 'EV Charger Installation', description: `Electric vehicle charger installation in ${city}.` }
    ],
    roofing: [
      { name: 'Roof Replacement', description: `Full roof replacement in ${city}. Free inspections.` },
      { name: 'Roof Repair', description: `Emergency roof leak repair in ${city}. Fast response.` },
      { name: 'Gutter Installation', description: `Gutter installation and replacement in ${city}.` }
    ],
    cleaning: [
      { name: 'House Cleaning', description: `Residential house cleaning services in ${city}.` },
      { name: 'Deep Cleaning', description: `Deep cleaning and move-in/move-out cleaning in ${city}.` }
    ]
  }

  for (const [key, services] of Object.entries(serviceMap)) {
    if (lower.includes(key)) return services
  }

  return [
    { name: `${trade} Services`, description: `Professional ${trade} services in ${city}.` },
    { name: `${trade} Repair`, description: `${trade} repair and maintenance in ${city}.` }
  ]
}

function getTradeDefaultFAQs(
  trade: string,
  city: string,
  businessName: string
): Array<{ question: string; answer: string }> {
  const lower = trade.toLowerCase()

  if (lower.includes('hvac')) return [
    { question: `How much does AC repair cost in ${city}?`, answer: `AC repair costs in ${city} typically range from $150 to $600 depending on the issue. ${businessName} provides upfront pricing before any work begins.` },
    { question: 'How often should I service my HVAC system?', answer: 'HVAC systems should be serviced twice a year — once in spring before cooling season and once in fall before heating season. Regular maintenance extends equipment life and improves efficiency.' },
    { question: `Do you offer emergency HVAC service in ${city}?`, answer: `Yes, ${businessName} offers emergency HVAC service in ${city} and surrounding areas. Contact us for fast response times.` },
    { question: 'What are signs my AC needs repair?', answer: 'Common signs include warm air from vents, unusual noises, frequent cycling, high energy bills, and ice forming on the unit. Contact an HVAC technician if you notice any of these.' },
    { question: 'How long does an HVAC system last?', answer: 'Most HVAC systems last 15-20 years with proper maintenance. If your system is over 10 years old and needs frequent repairs, replacement may be more cost-effective.' }
  ]

  if (lower.includes('plumb')) return [
    { question: `How much does a plumber cost in ${city}?`, answer: `Plumber rates in ${city} typically range from $100 to $300 per hour depending on the job complexity. ${businessName} provides upfront quotes before starting work.` },
    { question: 'What should I do if I have a burst pipe?', answer: 'Immediately shut off your main water valve, then call an emergency plumber. Turn off your water heater to prevent damage, and open faucets to drain remaining water.' },
    { question: 'How can I tell if I have a hidden water leak?', answer: 'Signs include unexplained increases in your water bill, wet spots on walls or floors, the sound of running water when nothing is on, and low water pressure.' },
    { question: 'How long does water heater installation take?', answer: 'Most water heater installations take 2-4 hours. Tank water heaters are typically faster than tankless installations, which may require additional gas or electrical work.' },
    { question: `Do you offer same-day plumbing service in ${city}?`, answer: `Yes, ${businessName} offers same-day service for urgent plumbing issues in ${city}. Emergency service is available for burst pipes, major leaks and backups.` }
  ]

  return [
    { question: `How much do your services cost in ${city}?`, answer: `${businessName} provides free estimates for all jobs in ${city}. Pricing depends on the scope of work — contact us for an accurate quote.` },
    { question: 'Are you licensed and insured?', answer: `Yes, ${businessName} is fully licensed and insured in ${city}. We carry general liability and workers compensation insurance.` },
    { question: 'How quickly can you respond?', answer: `${businessName} offers fast response times in ${city} and surrounding areas. For emergencies, we aim to arrive within 2-4 hours.` },
    { question: 'Do you offer free estimates?', answer: 'Yes, we provide free estimates on all projects. Contact us to schedule an on-site assessment with no obligation.' },
    { question: 'What areas do you serve?', answer: `${businessName} primarily serves ${city} and the surrounding area. Contact us to confirm service to your specific location.` }
  ]
}

// Get current schema status for a business
export async function getSchemaStatus(businessId: string): Promise<{
  localBusiness: boolean
  faq: boolean
  service: boolean
  generatedAt: string | null
  totalPoints: number
}> {
  const { data } = await supabaseAdmin
    .from('businesses')
    .select('schema_local_business, schema_faq, schema_service, schema_generated_at')
    .eq('id', businessId)
    .single()

  const lb = data?.schema_local_business || false
  const faq = data?.schema_faq || false
  const svc = data?.schema_service || false

  const totalPoints = (lb ? 5 : 0) + (faq ? 5 : 0) + (svc ? 5 : 0)

  return {
    localBusiness: lb,
    faq,
    service: svc,
    generatedAt: data?.schema_generated_at || null,
    totalPoints
  }
}
