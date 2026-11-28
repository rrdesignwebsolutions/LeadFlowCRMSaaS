export type HumanRequest = {
  id: string
  humanRequestedAt: string
  name: string | null
  phone: string
}

export function newHumanRequests(
  previous: Map<string, string> | null,
  current: HumanRequest[],
) {
  const next = new Map(current.map((item) => [item.id, item.humanRequestedAt]))
  return {
    next,
    arrivals: previous === null
      ? []
      : current.filter((item) => previous.get(item.id) !== item.humanRequestedAt),
  }
}
