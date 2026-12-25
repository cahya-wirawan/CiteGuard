import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { type AccountChange, api, type PlanLimits, type User } from "@/lib/api";
import { usageKey } from "@/usage/queries";

export const PAGE_SIZE = 50;

const accountsKey = ["admin", "accounts"] as const;
const plansKey = ["admin", "plans"] as const;

export function useAccounts(status: User["status"] | undefined, page: number) {
  return useQuery({
    queryKey: [...accountsKey, status ?? "all", page],
    queryFn: () => api.adminAccounts({ status, limit: PAGE_SIZE, offset: page * PAGE_SIZE }),
    placeholderData: keepPreviousData,
  });
}

/** How many accounts wait for approval, for the header and the accounts list.
 * Under the accounts key, so a change to an account counts again; also every
 * minute, so a new sign-up shows without a reload. Only asked for an admin. */
export function usePendingCount(enabled: boolean) {
  return useQuery({
    queryKey: [...accountsKey, "pending-count"],
    queryFn: async () => (await api.adminAccounts({ status: "pending", limit: 1, offset: 0 })).total,
    enabled,
    refetchInterval: 60_000,
  });
}

/** A change to one account. The list is fetched again afterwards, since a change
 * of status can move the account out of the filtered list. */
export function useChangeAccount() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, change }: { id: string; change: AccountChange }) =>
      api.changeAccount(id, change),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: accountsKey });
      // A plan's user count, and the admin's own usage panel if they moved themselves.
      void queryClient.invalidateQueries({ queryKey: plansKey });
      void queryClient.invalidateQueries({ queryKey: usageKey });
    },
  });
}

export function useUsageReport(period: string) {
  return useQuery({
    queryKey: ["admin", "usage", period],
    queryFn: () => api.usageReport(period),
    placeholderData: keepPreviousData,
  });
}

export function usePlans() {
  return useQuery({ queryKey: plansKey, queryFn: api.adminPlans });
}

export function useSavePlan() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: ({ id, name, limits }: { id?: string; name: string; limits: PlanLimits }) =>
      id ? api.changePlan(id, { name, ...limits }) : api.createPlan({ name, ...limits }),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: plansKey });
      // A renamed plan is renamed on its accounts too.
      void queryClient.invalidateQueries({ queryKey: accountsKey });
      void queryClient.invalidateQueries({ queryKey: usageKey });
    },
  });
}
