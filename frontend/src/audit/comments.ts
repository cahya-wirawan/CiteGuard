/* A run's comments on its findings (W4-01; TDD §8, "Supervisor access"): read
   once per run, and kept in the cache as comments are added and deleted. The
   owner and the supervisors the project is shared with both comment. */

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";

import { api, describeError, type FindingComment } from "@/lib/api";

export const commentsKey = (runId: string) => ["audit-comments", runId] as const;

export interface CommentsControl {
  /** The run's comments, oldest first; undefined while loading. */
  items: FindingComment[] | undefined;
  loadError: string | null;
  add: (claimId: string, body: string, onDone?: () => void) => void;
  remove: (commentId: string) => void;
  adding: boolean;
  /** The last add or delete that failed, said in words. */
  error: string | null;
}

export function useComments(runId: string): CommentsControl {
  const queryClient = useQueryClient();
  const key = commentsKey(runId);
  const list = useQuery({ queryKey: key, queryFn: () => api.listComments(runId) });
  const add = useMutation({
    mutationFn: ({ claimId, body }: { claimId: string; body: string; onDone?: () => void }) =>
      api.addComment(runId, claimId, body),
    onSuccess: (comment, { onDone }) => {
      queryClient.setQueryData<FindingComment[]>(key, (old) => [...(old ?? []), comment]);
      onDone?.();
    },
  });
  const remove = useMutation({
    mutationFn: (commentId: string) => api.deleteComment(runId, commentId),
    onSuccess: (_, commentId) =>
      queryClient.setQueryData<FindingComment[]>(key, (old) => (old ?? []).filter((c) => c.id !== commentId)),
  });
  const failed = add.error ?? remove.error;
  return {
    items: list.data,
    loadError: list.error ? describeError(list.error) : null,
    add: (claimId, body, onDone) => add.mutate({ claimId, body, onDone }),
    remove: (commentId) => remove.mutate(commentId),
    adding: add.isPending,
    error: failed ? describeError(failed) : null,
  };
}
