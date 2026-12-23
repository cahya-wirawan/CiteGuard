import { Ban, Clock } from "lucide-react";
import type { ReactNode } from "react";
import { useNavigate } from "react-router";

import { RequireAuth, useCurrentUser, useLogout } from "@/auth/session";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import type { User } from "@/lib/api";
import { AuthLayout } from "@/pages/LoginPage";

/** What a signed-in user whose account is not active sees instead of the app
 * (TDD §8, "Accounts"; W4-11). The API refuses them everything but /auth/me. */
export function AccountStatusPage({ user }: { user: User }) {
  const logout = useLogout();
  const navigate = useNavigate();
  const logOut = () =>
    logout.mutate(undefined, { onSettled: () => navigate("/login", { replace: true }) });
  const pending = user.status === "pending";
  const Icon = pending ? Clock : Ban;
  return (
    <AuthLayout title={pending ? "Waiting for approval" : "Account suspended"}>
      <Card>
        <CardHeader>
          <CardTitle>
            <h1 className="flex items-center gap-2">
              <Icon aria-hidden className="size-5" />
              {pending ? "Waiting for approval" : "Account suspended"}
            </h1>
          </CardTitle>
          <CardDescription>Signed in as {user.email}</CardDescription>
        </CardHeader>
        <CardContent className="grid gap-4">
          <p className="text-sm">
            {pending
              ? "Your account was created and is waiting for an administrator to approve it. Log in again once you have heard that it was approved."
              : "Your account was suspended by an administrator, so you cannot open or audit projects. Contact the administrator of this site if you think this is a mistake."}
          </p>
          <Button variant="outline" onClick={logOut} disabled={logout.isPending}>
            Log out
          </Button>
        </CardContent>
      </Card>
    </AuthLayout>
  );
}

/** RequireAuth, then the account's status: the page above unless it is active. */
export function RequireAccount({ children }: { children: ReactNode }) {
  return (
    <RequireAuth>
      <ActiveOnly>{children}</ActiveOnly>
    </RequireAuth>
  );
}

function ActiveOnly({ children }: { children: ReactNode }) {
  const { data: user } = useCurrentUser();
  if (user && user.status !== "active") return <AccountStatusPage user={user} />;
  return children;
}
