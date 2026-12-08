export const saleOrigins = [
  ["unknown", "Desconhecida"],
  ["meta_ads", "Meta Ads"],
  ["google_ads", "Google Ads"],
  ["instagram_organic", "Instagram orgânico"],
  ["referral", "Indicação"],
  ["whatsapp_direct", "WhatsApp direto"],
  ["in_person", "Visita presencial"],
  ["returning_customer", "Cliente recorrente"],
  ["organic_website", "Site orgânico"],
] as const

export type SaleOrigin = typeof saleOrigins[number][0]
export const originLabel = (origin: string) => saleOrigins.find(([value]) => value === origin)?.[1] ?? "Desconhecida"
