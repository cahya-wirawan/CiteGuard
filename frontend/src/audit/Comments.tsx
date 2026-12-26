/* The comments on one claim, under its revision in the workbench (W4-01). The
   owner and a supervisor discuss a finding here; a comment changes no verdict
   and is never sent to a model. */

import { MessageSquare, Send, Trash2 } from "lucide-react";
import { type FormEvent, useId, useState } from "react";

import type { CommentsControl } from "@/audit/comments";
import { Button } from "@/components/ui/button";

const MAX_LENGTH = 4000;

const when = (iso: string) => new Date(iso).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });

export function Comments({ claimId, control }: { claimId: string; control: CommentsControl }) {
  const id = useId();
  const [body, setBody] = useState("");
  const items = control.items?.filter((comment) => comment.claim_id === claimId) ?? [];

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (body.trim()) control.add(claimId, body.trim(), () => setBody(""));
  };

  return (
    <section aria-labelledby={`${id}-heading`} className="flex flex-col gap-3 border-t pt-4">
      <h3
        id={`${id}-heading`}
        className="flex items-center gap-1.5 text-xs font-medium tracking-wide text-muted-foreground uppercase"
      >
        <MessageSquare className="size-3.5" aria-hidden />
        Comments{items.length > 0 && ` (${items.length})`}
      </h3>
      {control.loadError && (
        <p role="alert" className="text-sm text-status-contradicted">
          The comments could not be loaded: {control.loadError}
        </p>
      )}
      {items.length > 0 && (
        <ol className="flex flex-col gap-2">
          {items.map((comment) => (
            <li key={comment.id} className="rounded-lg border bg-card p-3 text-sm">
              <p className="flex flex-wrap items-baseline justify-between gap-x-2 text-xs text-muted-foreground">
                <span>
                  <span className="font-medium text-foreground">{comment.mine ? "You" : comment.author}</span>,{" "}
                  <time dateTime={comment.created_at}>{when(comment.created_at)}</time>
                </span>
                {comment.can_delete && (
                  <Button
                    type="button"
                    variant="ghost"
                    size="sm"
                    className="h-6 px-1.5"
                    onClick={() => control.remove(comment.id)}
                    aria-label={`Delete the comment by ${comment.mine ? "you" : comment.author}`}
                  >
                    <Trash2 aria-hidden />
                  </Button>
                )}
              </p>
              <p className="mt-1 whitespace-pre-wrap">{comment.body}</p>
            </li>
          ))}
        </ol>
      )}
      <form onSubmit={submit} className="flex flex-col gap-2">
        <label htmlFor={`${id}-body`} className="sr-only">
          Comment on this finding
        </label>
        <textarea
          id={`${id}-body`}
          value={body}
          maxLength={MAX_LENGTH}
          rows={3}
          onChange={(event) => setBody(event.target.value)}
          placeholder="Comment on this finding"
          className="min-h-16 w-full rounded-md border border-input bg-card px-3 py-2 text-sm shadow-xs outline-none focus-visible:border-ring focus-visible:ring-[3px] focus-visible:ring-ring"
        />
        <div className="flex items-center justify-between gap-2">
          <p className="text-xs text-muted-foreground">Seen by the owner and the supervisors.</p>
          <Button type="submit" size="sm" variant="outline" disabled={!body.trim() || control.adding}>
            <Send aria-hidden />
            Add comment
          </Button>
        </div>
        {control.error && (
          <p role="alert" className="text-sm text-status-contradicted">
            {control.error}
          </p>
        )}
      </form>
    </section>
  );
}
