import { vi } from "vitest";

import type {
  AdminAccount,
  AuthConfig,
  FindingComment,
  Paper,
  PaperImport,
  Plan,
  Project,
  ProjectShare,
  Usage,
  UsageReport,
  User,
  Workers,
} from "@/lib/api";

/** A fake of the backend's /api/v1 routes, installed as `fetch`. It answers with
 * the same status codes and problem documents as the real API (TDD §7.1, §8). */

export const DEMO: User = {
  id: "0190a3c4-0000-7000-8000-000000000001",
  email: "researcher@citeguard.local",
  display_name: "Demo Researcher",
  auth_provider: "dev_local",
  status: "active",
  role: "user",
};

export const PASSWORD = "citeguard-demo";

/** GET /usage for a user on the `standard` plan early in December 2026. */
export const STANDARD_USAGE: Usage = {
  plan: "standard",
  claims: { limit: 500, used: 120, period: "2026-12", resets_at: "2027-01-01T00:00:00Z" },
  papers: { limit: 200, used: 14, period: "2026-12", resets_at: "2027-01-01T00:00:00Z" },
  lookups: { limit: 1000, used: 0, period: "2026-12-03", resets_at: "2026-12-04T00:00:00Z" },
  projects: { limit: 10, used: 1 },
  concurrent_audits: { limit: 1, used: 0 },
  max_papers_per_project: 300,
};

/** The plans the migration creates, as GET /admin/plans lists them. */
export const PLANS: Plan[] = [
  {
    id: "0190a3c4-0000-7000-a000-000000000001",
    name: "standard",
    claims_per_month: 500,
    papers_per_month: 200,
    max_projects: 10,
    max_papers_per_project: 300,
    lookups_per_day: 1000,
    concurrent_audits: 1,
    users: 2,
  },
  {
    id: "0190a3c4-0000-7000-a000-000000000002",
    name: "unlimited",
    claims_per_month: null,
    papers_per_month: null,
    max_projects: null,
    max_papers_per_project: null,
    lookups_per_day: null,
    concurrent_audits: 3,
    users: 1,
  },
];

/** GET /admin/users: the demo admin, an active user and one waiting for approval. */
export const ACCOUNTS: AdminAccount[] = [
  {
    id: "0190a3c4-0000-7000-8000-000000000003",
    email: "newcomer@uni.example",
    display_name: null,
    auth_provider: "google",
    status: "pending",
    role: "user",
    plan: "standard",
    created_at: "2026-12-20T09:00:00Z",
    last_login_at: "2026-12-20T09:00:00Z",
    last_seen_at: "2026-12-20T09:00:00Z",
    usage: { claims: 0, papers: 0, lookups: 0 },
  },
  {
    id: "0190a3c4-0000-7000-8000-000000000002",
    email: "grace@uni.example",
    display_name: "Grace",
    auth_provider: "google",
    status: "active",
    role: "user",
    plan: "standard",
    created_at: "2026-12-10T09:00:00Z",
    last_login_at: "2026-12-12T08:30:00Z",
    last_seen_at: "2026-12-14T16:45:00Z",
    usage: { claims: 120, papers: 14, lookups: 3 },
  },
  {
    id: DEMO.id,
    email: DEMO.email,
    display_name: DEMO.display_name,
    auth_provider: "dev_local",
    status: "active",
    role: "admin",
    plan: "unlimited",
    created_at: "2026-12-01T09:00:00Z",
    last_login_at: null,
    last_seen_at: null,
    usage: { claims: 0, papers: 0, lookups: 0 },
  },
];

type Handler = (body: unknown) => Response | Promise<Response>;

const sha256Of = (n: number) => n.toString(16).padStart(64, "0");

export function json(status: number, body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

export function problem(status: number, code: string, detail?: string, extra = {}): Response {
  return new Response(JSON.stringify({ type: "about:blank", status, code, detail, ...extra }), {
    status,
    headers: { "content-type": "application/problem+json" },
  });
}

export interface FakeApi {
  calls: string[];
  projects: Project[];
  /** "valid", "expired" (next call answers access_token_expired) or "none". */
  session: "valid" | "expired" | "none";
  refreshWorks: boolean;
  config: AuthConfig;
  /** The signed-in user, as /auth/me and the dev login return it. */
  user: User;
  /** Each project's papers, by project ID; uploads add to it as PENDING. */
  papers: Record<string, Paper[]>;
  /** GET /workers: both running unless a test stops one. */
  workers: Workers;
  /** GET /usage. */
  usage: Usage;
  /** The administration routes' accounts and plans; only an admin `user` reaches them. */
  accounts: AdminAccount[];
  plans: Plan[];
  /** GET /admin/usage, by period; a period not listed used nothing. */
  usageReports: Record<string, UsageReport>;
  /** Each project's shares, by project ID (W4-01). */
  shares: Record<string, ProjectShare[]>;
  /** Each run's comments, by run ID (W4-01); new ones are the signed-in user's. */
  comments: Record<string, FindingComment[]>;
  /** Moves a paper on, as the ingest worker would. */
  ingest: (citeKey: string, change: Partial<Paper>) => void;
  /** Overrides one route, as "METHOD /path". */
  on: (route: string, handler: Handler) => void;
}

/** A project as tests write it: owned by the signed-in user unless it says otherwise. */
export type ProjectSeed = Omit<Project, "role" | "owner"> & Partial<Pick<Project, "role" | "owner">>;

export function installFakeApi(options: { session?: FakeApi["session"]; projects?: ProjectSeed[] } = {}) {
  const overrides = new Map<string, Handler>();
  const api: FakeApi = {
    calls: [],
    projects: (options.projects ?? []).map((project) => ({ role: "owner", owner: null, ...project })),
    session: options.session ?? "none",
    refreshWorks: true,
    config: { auth_mode: "dev", login_url: "/api/v1/auth/dev/login" },
    user: DEMO,
    papers: {},
    workers: { ingest: { running: true }, audit: { running: true } },
    usage: STANDARD_USAGE,
    accounts: ACCOUNTS.map((account) => ({ ...account, usage: { ...account.usage } })),
    plans: PLANS.map((plan) => ({ ...plan })),
    usageReports: {},
    shares: {},
    comments: {},
    ingest: (citeKey, change) => {
      for (const papers of Object.values(api.papers)) {
        const index = papers.findIndex((paper) => paper.cite_key === citeKey);
        const paper = papers[index];
        if (paper) papers[index] = { ...paper, ...change };
      }
    },
    on: (route, handler) => overrides.set(route, handler),
  };

  /** Shares (owner only) and comments (owner and supervisor), as the API answers them. */
  const sharingRoute = (method: string, path: string, body: unknown): Handler | undefined => {
    const shares = path.match(/^\/api\/v1\/projects\/([^/]+)\/shares(?:\/([^/]+))?$/);
    if (shares) {
      const [, projectId = "", shareId] = shares;
      return () =>
        authenticated(() => {
          const project = api.projects.find((p) => p.id === projectId);
          if (!project || project.role !== "owner") return problem(404, "project_not_found", "No such project.");
          const list = (api.shares[projectId] ??= []);
          if (method === "GET" && !shareId) return json(200, { items: list });
          if (method === "POST" && !shareId) {
            const email = (body as { email: string }).email.trim().toLowerCase();
            if (list.some((share) => share.email === email)) {
              return problem(409, "already_shared", `The project is already shared with ${email}.`);
            }
            if (email === api.user.email) {
              return problem(409, "own_address", "That is your own address; you own this project.");
            }
            const share: ProjectShare = {
              id: `0190a3c4-0000-7000-a000-${String(list.length + 1).padStart(12, "0")}`,
              email,
              created_at: "2026-12-26T10:00:00Z",
              has_account: email.endsWith("@uni.example"),
            };
            list.push(share);
            return json(201, share);
          }
          if (method === "DELETE" && shareId) {
            const index = list.findIndex((share) => share.id === shareId);
            if (index < 0) return problem(404, "share_not_found", "No such share in this project.");
            list.splice(index, 1);
            return new Response(null, { status: 204 });
          }
          return problem(405, "method_not_allowed");
        });
    }
    const comments = path.match(/^\/api\/v1\/audits\/([^/]+)\/(?:claims\/([^/]+)\/)?comments(?:\/([^/]+))?$/);
    if (comments) {
      const [, runId = "", claimId, commentId] = comments;
      return () =>
        authenticated(() => {
          const list = (api.comments[runId] ??= []);
          if (method === "GET" && !claimId && !commentId) return json(200, { items: list });
          if (method === "POST" && claimId) {
            const text = (body as { body: string }).body.trim();
            if (!text) return problem(422, "validation_failed", "The request is invalid.");
            const comment: FindingComment = {
              id: `0190a3c4-0000-7000-b000-${String(list.length + 1).padStart(12, "0")}`,
              claim_id: claimId,
              author: api.user.display_name ?? api.user.email,
              body: text,
              created_at: "2026-12-26T10:00:00Z",
              mine: true,
              can_delete: true,
            };
            list.push(comment);
            return json(201, comment);
          }
          if (method === "DELETE" && commentId) {
            const index = list.findIndex((comment) => comment.id === commentId);
            if (index < 0) return problem(404, "comment_not_found", "No such comment in this audit.");
            if (!list[index]!.can_delete) {
              return problem(403, "not_your_comment", "Only its author or the project's owner can delete it.");
            }
            list.splice(index, 1);
            return new Response(null, { status: 204 });
          }
          return problem(405, "method_not_allowed");
        });
    }
    return undefined;
  };

  const papersRoute = (projectId: string, method: string): Handler => (body) =>
    authenticated(() => {
      if (!api.projects.some((p) => p.id === projectId)) {
        return problem(404, "project_not_found", "Project not found.");
      }
      const papers = (api.papers[projectId] ??= []);
      if (method === "GET") {
        const items = [...papers].sort((a, b) => (a.cite_key < b.cite_key ? -1 : 1));
        return json(200, { items });
      }
      const form = body as FormData;
      const file = form.get("file") as File;
      const citeKey = String(form.get("cite_key"));
      if (file.type !== "application/pdf") {
        return problem(415, "unsupported_media_type", "The file must be sent as application/pdf.");
      }
      if (papers.some((paper) => paper.cite_key === citeKey)) {
        return problem(409, "duplicate_cite_key", `The project already has a paper with cite key '${citeKey}'.`);
      }
      const year = form.get("year");
      const paper: Paper = {
        id: `0190a3c4-0000-7000-9000-${String(papers.length + 1).padStart(12, "0")}`,
        cite_key: citeKey,
        title: (form.get("title") as string | null) || null,
        pub_year: year ? Number(year) : null,
        doi: (form.get("doi") as string | null) || null,
        doc_sha256: sha256Of(papers.length + 1),
        source_url: null,
        ingest_status: "PENDING",
        page_count: null,
        chunk_count: 0,
        ingest_error: null,
        graph_status: "PENDING",
        graph_error: null,
        created_at: new Date().toISOString(),
      };
      papers.push(paper);
      return json(201, paper);
    });

  /** POST /projects/{id}/papers/import: PENDING papers without a PDF yet. */
  const importRoute = (projectId: string): Handler => (body) =>
    authenticated(() => {
      if (!api.projects.some((p) => p.id === projectId)) {
        return problem(404, "project_not_found", "Project not found.");
      }
      const papers = (api.papers[projectId] ??= []);
      const items = (body as { papers: PaperImport[] }).papers;
      const taken = items.find((item) => papers.some((paper) => paper.cite_key === item.cite_key));
      if (taken) {
        return problem(409, "duplicate_cite_key", `The project already has a paper with cite key '${taken.cite_key}'.`);
      }
      const created = items.map((item, index): Paper => ({
        id: `0190a3c4-0000-7000-9100-${String(papers.length + index + 1).padStart(12, "0")}`,
        cite_key: item.cite_key,
        title: item.title ?? null,
        pub_year: item.year ?? null,
        doi: item.doi ?? null,
        doc_sha256: null,
        source_url: item.pdf_url,
        ingest_status: "PENDING",
        page_count: null,
        chunk_count: 0,
        ingest_error: null,
        graph_status: "PENDING",
        graph_error: null,
        created_at: new Date().toISOString(),
      }));
      papers.push(...created);
      return json(201, { items: created });
    });

  const authenticated = (handler: () => Response): Response => {
    if (api.session === "none") return problem(401, "not_authenticated", "Log in to continue.");
    if (api.session === "expired") {
      return problem(401, "access_token_expired", "The access token has expired.");
    }
    return handler();
  };

  /** The administration routes (TDD §8): 404 for anyone who is not an admin. */
  const adminRoute = (method: string, url: URL, body: unknown): Handler | undefined => {
    const path = url.pathname;
    const userMatch = path.match(/^\/api\/v1\/admin\/users\/([^/]+)$/);
    const planMatch = path.match(/^\/api\/v1\/admin\/plans\/([^/]+)$/);
    const known =
      (path === "/api/v1/admin/usage" && method === "GET") ||
      (path === "/api/v1/admin/users" && method === "GET") ||
      (path === "/api/v1/admin/plans" && (method === "GET" || method === "POST")) ||
      ((userMatch || planMatch) && method === "PATCH");
    if (!known) return undefined;
    return () =>
      authenticated(() => {
        if (api.user.role !== "admin") return problem(404, "not_found", "Not Found");
        if (path === "/api/v1/admin/usage") {
          const period = url.searchParams.get("period") ?? "";
          return json(200, api.usageReports[period] ?? { period, items: [] });
        }
        if (path === "/api/v1/admin/users") {
          const status = url.searchParams.get("status");
          const limit = Number(url.searchParams.get("limit") ?? 100);
          const offset = Number(url.searchParams.get("offset") ?? 0);
          const matching = api.accounts.filter((account) => !status || account.status === status);
          return json(200, { items: matching.slice(offset, offset + limit), total: matching.length });
        }
        if (userMatch) {
          const account = api.accounts.find((candidate) => candidate.id === userMatch[1]);
          if (!account) return problem(404, "user_not_found", "No such user.");
          const change = body as Partial<AdminAccount>;
          if (account.id === api.user.id && (change.status || change.role)) {
            return problem(409, "own_account", "You cannot change your own status or role; ask another admin.");
          }
          if (change.plan && !api.plans.some((plan) => plan.name === change.plan)) {
            return problem(422, "unknown_plan", `No plan is called '${change.plan}'.`);
          }
          Object.assign(account, change);
          for (const plan of api.plans) {
            plan.users = api.accounts.filter((candidate) => candidate.plan === plan.name).length;
          }
          return json(200, account);
        }
        if (path === "/api/v1/admin/plans" && method === "GET") return json(200, { items: api.plans });
        const sent = body as Partial<Plan>;
        if (sent.name && api.plans.some((plan) => plan.name === sent.name && plan.id !== planMatch?.[1])) {
          return problem(409, "plan_exists", `A plan called '${sent.name}' exists already.`);
        }
        if (planMatch) {
          const plan = api.plans.find((candidate) => candidate.id === planMatch[1]);
          if (!plan) return problem(404, "plan_not_found", "No such plan.");
          for (const account of api.accounts) {
            if (sent.name && account.plan === plan.name) account.plan = sent.name;
          }
          Object.assign(plan, sent);
          return json(200, plan);
        }
        const created: Plan = {
          id: `0190a3c4-0000-7000-a000-${String(api.plans.length + 1).padStart(12, "0")}`,
          users: 0,
          ...(sent as Omit<Plan, "id" | "users">),
        };
        api.plans.push(created);
        api.plans.sort((a, b) => (a.name < b.name ? -1 : 1));
        return json(201, created);
      });
  };

  const routes: Record<string, Handler> = {
    "GET /api/v1/auth/config": () => json(200, api.config),
    "GET /api/v1/auth/me": () => authenticated(() => json(200, api.user)),
    "POST /api/v1/auth/dev/login": (body) => {
      const { email, password } = body as { email: string; password: string };
      if (email.trim().toLowerCase() !== DEMO.email || password !== PASSWORD) {
        return problem(401, "invalid_credentials", "The email or password is wrong.");
      }
      api.session = "valid";
      return json(200, api.user);
    },
    "POST /api/v1/auth/dev/register": (body) => {
      const { email } = body as { email: string };
      if (email === DEMO.email) {
        return problem(409, "duplicate_email", "This email is already registered.");
      }
      api.session = "valid";
      return json(201, { ...DEMO, email, display_name: null });
    },
    "POST /api/v1/auth/refresh": () => {
      if (!api.refreshWorks) return problem(401, "not_authenticated", "Log in to continue.");
      api.session = "valid";
      return new Response(null, { status: 204 });
    },
    "POST /api/v1/auth/logout": () => {
      api.session = "none";
      return new Response(null, { status: 204 });
    },
    "GET /api/v1/workers": () => authenticated(() => json(200, api.workers)),
    "GET /api/v1/usage": () => authenticated(() => json(200, api.usage)),
    "GET /api/v1/projects": () => authenticated(() => json(200, { items: api.projects })),
    "POST /api/v1/projects": (body) =>
      authenticated(() => {
        const title = (body as { title: string }).title.trim();
        if (!title) {
          return problem(422, "validation_failed", "The request is invalid.", {
            errors: [{ loc: ["body", "title"], msg: "String should have at least 1 character", type: "string_too_short" }],
          });
        }
        const project: Project = {
          id: `0190a3c4-0000-7000-8000-${String(api.projects.length + 100).padStart(12, "0")}`,
          title,
          created_at: "2026-12-03T10:00:00Z",
          role: "owner",
          owner: null,
        };
        api.projects.push(project);
        return json(201, project);
      }),
  };

  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), "http://localhost");
    const route = `${init?.method ?? "GET"} ${url.pathname}`;
    api.calls.push(route);
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : init?.body;
    const projectMatch = url.pathname.match(/^\/api\/v1\/projects\/([^/]+)$/);
    const papersMatch = url.pathname.match(/^\/api\/v1\/projects\/([^/]+)\/papers$/);
    const importMatch = url.pathname.match(/^\/api\/v1\/projects\/([^/]+)\/papers\/import$/);
    const method = init?.method ?? "GET";
    const handler =
      overrides.get(route) ??
      routes[route] ??
      adminRoute(method, url, body) ??
      (papersMatch && (method === "GET" || method === "POST")
        ? papersRoute(papersMatch[1] ?? "", method)
        : undefined) ??
      (importMatch && method === "POST" ? importRoute(importMatch[1] ?? "") : undefined) ??
      (projectMatch && (init?.method ?? "GET") === "GET"
        ? () =>
            authenticated(() => {
              const project = api.projects.find((p) => p.id === projectMatch[1]);
              return project
                ? json(200, project)
                : problem(404, "project_not_found", "Project not found.");
            })
        : undefined);
    const fallback = handler ?? sharingRoute(method, url.pathname, body);
    if (!fallback) return problem(404, "not_found", `No fake route for ${route}`);
    return fallback(body);
  });
  vi.stubGlobal("fetch", fetchMock);
  return api;
}
