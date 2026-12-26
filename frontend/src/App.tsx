import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { lazy, Suspense, useState } from "react";
import { Link, Navigate, Route, Routes } from "react-router";

import { useCurrentUser } from "@/auth/session";
import { PageTitle } from "@/components/AppShell";
import { LoadingState } from "@/components/states";
import { ThemeToggle } from "@/components/ThemeToggle";
import { ApiError } from "@/lib/api";
import { RequireAccount } from "@/pages/AccountStatusPage";
import { LandingPage } from "@/pages/LandingPage";
import { LoginPage } from "@/pages/LoginPage";
import { ProjectPage } from "@/pages/ProjectPage";
import { ProjectsPage } from "@/pages/ProjectsPage";
import { RegisterPage } from "@/pages/RegisterPage";
import { WelcomePage } from "@/pages/WelcomePage";

export function createQueryClient(): QueryClient {
  return new QueryClient({
    defaultOptions: {
      queries: {
        // Retrying a 4xx (not found, logged out) only delays the answer.
        retry: (failures, error) =>
          !(error instanceof ApiError && error.status < 500) && failures < 2,
        refetchOnWindowFocus: false,
      },
    },
  });
}

// Loaded when first opened, to keep the first page small.
const CorpusPage = lazy(() =>
  import("@/pages/CorpusPage").then((module) => ({ default: module.CorpusPage })),
);

// The live workbench brings CodeMirror, so it is its own chunk too.
const AuditRunPage = lazy(() => import("@/pages/AuditRunPage"));
const CompareRunsPage = lazy(() => import("@/pages/CompareRunsPage"));
const AuditReportPage = lazy(() => import("@/pages/AuditReportPage"));
const ThesisAuditPage = lazy(() => import("@/pages/ThesisAuditPage"));

const ProjectGraphPage = lazy(() =>
  import("@/pages/ProjectGraphPage").then((module) => ({ default: module.ProjectGraphPage })),
);

// The benchmark dashboard (W4-07), with the results summaries read at build time.
const BenchmarksPage = lazy(() => import("@/pages/BenchmarksPage"));

// The administration page (W4-11), opened only by admins.
const AdminPage = lazy(() =>
  import("@/admin/AdminPage").then((module) => ({ default: module.AdminPage })),
);

const pageFallback = <LoadingState className="p-6" />;

// The workbench over recorded data, in the development server only (and in tests).
const RecordedWorkbenchPage = import.meta.env.DEV
  ? lazy(() => import("@/pages/RecordedWorkbenchPage"))
  : null;
const RecordedGraphPage = import.meta.env.DEV
  ? lazy(() => import("@/pages/RecordedGraphPage"))
  : null;

export function AppRoutes() {
  return (
    <Routes>
      <Route path="/login" element={<LoginPage />} />
      <Route path="/register" element={<RegisterPage />} />
      <Route
        path="/welcome"
        element={
          <RequireAccount>
            <WelcomePage />
          </RequireAccount>
        }
      />
      <Route
        path="/projects"
        element={
          <RequireAccount>
            <ProjectsPage />
          </RequireAccount>
        }
      />
      <Route
        path="/projects/:projectId"
        element={
          <RequireAccount>
            <ProjectPage />
          </RequireAccount>
        }
      />
      <Route
        path="/projects/:projectId/corpus"
        element={
          <RequireAccount>
            <Suspense fallback={pageFallback}>
              <CorpusPage />
            </Suspense>
          </RequireAccount>
        }
      />
      <Route
        path="/projects/:projectId/audits/:runId"
        element={
          <RequireAccount>
            <Suspense fallback={pageFallback}>
              <AuditRunPage />
            </Suspense>
          </RequireAccount>
        }
      />
      <Route
        path="/projects/:projectId/audits/:runId/compare"
        element={
          <RequireAccount>
            <Suspense fallback={pageFallback}>
              <CompareRunsPage />
            </Suspense>
          </RequireAccount>
        }
      />
      <Route
        path="/projects/:projectId/audits/:runId/report"
        element={
          <RequireAccount>
            <Suspense fallback={pageFallback}>
              <AuditReportPage />
            </Suspense>
          </RequireAccount>
        }
      />
      <Route
        path="/projects/:projectId/thesis-audits/:thesisAuditId"
        element={
          <RequireAccount>
            <Suspense fallback={pageFallback}>
              <ThesisAuditPage />
            </Suspense>
          </RequireAccount>
        }
      />
      <Route
        path="/projects/:projectId/graph"
        element={
          <RequireAccount>
            <Suspense fallback={pageFallback}>
              <ProjectGraphPage />
            </Suspense>
          </RequireAccount>
        }
      />
      <Route
        path="/benchmarks"
        element={
          <RequireAccount>
            <Suspense fallback={pageFallback}>
              <BenchmarksPage />
            </Suspense>
          </RequireAccount>
        }
      />
      <Route
        path="/admin"
        element={
          <RequireAccount>
            <Suspense fallback={pageFallback}>
              <AdminPage />
            </Suspense>
          </RequireAccount>
        }
      />
      {RecordedGraphPage && (
        <Route
          path="/dev/graph"
          element={
            <Suspense fallback={pageFallback}>
              <RecordedGraphPage />
            </Suspense>
          }
        />
      )}
      {RecordedWorkbenchPage && (
        <Route
          path="/dev/workbench"
          element={
            <Suspense fallback={pageFallback}>
              <RecordedWorkbenchPage />
            </Suspense>
          }
        />
      )}
      <Route path="/" element={<Home />} />
      <Route path="/about" element={<LandingPage />} />
      <Route path="*" element={<NotFound />} />
    </Routes>
  );
}

/** What CiteGuard is, for a visitor; a logged-in user goes on to the projects, as the
 * Google login's redirect to the site's root expects. */
function Home() {
  const { data: user, isPending } = useCurrentUser();
  if (isPending) return pageFallback;
  return user ? <Navigate to="/projects" replace /> : <LandingPage />;
}

function NotFound() {
  return (
    <main id="main" className="relative flex min-h-svh flex-col items-center justify-center gap-3 px-4">
      <PageTitle title="Page not found" />
      <ThemeToggle className="absolute top-4 right-4" />
      <h1 className="font-serif text-3xl font-semibold">Page not found</h1>
      <p className="text-sm text-muted-foreground">There is no page at this address.</p>
      <Link to="/projects" className="text-sm text-primary underline underline-offset-4 hover:decoration-2">
        Go to your projects
      </Link>
    </main>
  );
}

/** The application inside a router (BrowserRouter in main.tsx, MemoryRouter in tests). */
export function App({ queryClient }: { queryClient?: QueryClient }) {
  const [client] = useState(() => queryClient ?? createQueryClient());
  return (
    <QueryClientProvider client={client}>
      <AppRoutes />
    </QueryClientProvider>
  );
}
