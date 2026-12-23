import { useQuery } from "@tanstack/react-query";

import { api } from "@/lib/api";

export const usageKey = ["usage"] as const;

/** The caller's plan and what is left of it (GET /usage, TDD §8). Fetched again
 * whenever a page that shows it opens, since audits and uploads change it. */
export function useUsage() {
  return useQuery({ queryKey: usageKey, queryFn: api.usage, staleTime: 0 });
}
