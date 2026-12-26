/* Sharing a project with a supervisor (W4-01; TDD §8, "Supervisor access"). The
   owner names an email address; whoever has an active account with it can read
   the project and comment on its findings, and nothing else. CiteGuard sends no
   email: the owner tells the supervisor. Shown to the owner only. */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { UserCheck, UserPlus, UserRound, X } from "lucide-react";
import { type FormEvent, useId, useState } from "react";

import { ErrorState, LoadingState } from "@/components/states";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { api, describeError, type ProjectShare } from "@/lib/api";
import { FormError } from "@/pages/LoginPage";

export const sharesKey = (projectId: string) => ["project-shares", projectId] as const;

export function Sharing({ projectId }: { projectId: string }) {
  const id = useId();
  const queryClient = useQueryClient();
  const [email, setEmail] = useState("");
  const shares = useQuery({ queryKey: sharesKey(projectId), queryFn: () => api.listShares(projectId) });
  const share = useMutation({
    mutationFn: (address: string) => api.shareProject(projectId, address),
    onSuccess: (created) => {
      setEmail("");
      queryClient.setQueryData<ProjectShare[]>(sharesKey(projectId), (old) => [...(old ?? []), created]);
    },
  });
  const unshare = useMutation({
    mutationFn: (shareId: string) => api.unshareProject(projectId, shareId),
    onSuccess: (_, shareId) =>
      queryClient.setQueryData<ProjectShare[]>(sharesKey(projectId), (old) =>
        (old ?? []).filter((item) => item.id !== shareId),
      ),
  });

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (email.trim()) share.mutate(email.trim());
  };

  return (
    <section aria-labelledby={`${id}-heading`} className="grid gap-3 rounded-xl border bg-card p-5">
      <div>
        <h2 id={`${id}-heading`} className="font-medium">
          Share with a supervisor
        </h2>
        <p className="mt-1 text-sm text-muted-foreground">
          Whoever signs in with this address can read the audits and comment on the findings. They cannot start
          audits, review fixes or change anything. CiteGuard sends no email, so tell them yourself.
        </p>
      </div>
      <form onSubmit={submit} className="flex flex-wrap items-end gap-2">
        <div className="grid min-w-56 flex-1 gap-1.5">
          <Label htmlFor={`${id}-email`}>Email address</Label>
          <Input
            id={`${id}-email`}
            type="email"
            autoComplete="off"
            value={email}
            onChange={(event) => setEmail(event.target.value)}
            placeholder="supervisor@university.example"
          />
        </div>
        <Button type="submit" variant="outline" disabled={!email.trim() || share.isPending}>
          <UserPlus aria-hidden />
          Share
        </Button>
      </form>
      {share.isError && <FormError message={describeError(share.error)} />}
      {unshare.isError && <FormError message={describeError(unshare.error)} />}
      {shares.isPending && <LoadingState label="Loading who it is shared with…" />}
      {shares.isError && <ErrorState error={shares.error} onRetry={() => void shares.refetch()} />}
      {shares.data && shares.data.length > 0 && (
        <ul className="divide-y rounded-lg border" aria-label="Shared with">
          {shares.data.map((item) => (
            <li key={item.id} className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 text-sm">
              <span className="flex min-w-0 items-center gap-2">
                {item.has_account ? (
                  <UserCheck className="size-4 shrink-0 text-status-supported" aria-hidden />
                ) : (
                  <UserRound className="size-4 shrink-0 text-muted-foreground" aria-hidden />
                )}
                <span className="truncate">{item.email}</span>
                <span className="text-xs text-muted-foreground">
                  {item.has_account ? "has an account" : "no account yet"}
                </span>
              </span>
              <Button
                type="button"
                variant="ghost"
                size="sm"
                onClick={() => unshare.mutate(item.id)}
                disabled={unshare.isPending}
                aria-label={`Stop sharing with ${item.email}`}
              >
                <X aria-hidden />
                Remove
              </Button>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
