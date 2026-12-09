import NextAuth from "next-auth";
import GitHub from "next-auth/providers/github";

/** True when GitHub OAuth is configured. Without it, dev runs anonymously; production refuses sessions. */
export const authConfigured = !!(process.env.AUTH_GITHUB_ID && process.env.AUTH_GITHUB_SECRET && process.env.AUTH_SECRET);

export const { handlers, auth, signIn, signOut } = NextAuth({
  providers: authConfigured ? [GitHub] : [],
  session: { strategy: "jwt" },
  callbacks: {
    jwt({ token, profile }) {
      if (profile) {
        token.ghId = String(profile.id);
        token.login = String((profile as { login?: string }).login ?? "");
      }
      return token;
    },
    session({ session, token }) {
      (session as { ghId?: string; login?: string }).ghId = token.ghId as string | undefined;
      (session as { ghId?: string; login?: string }).login = token.login as string | undefined;
      return session;
    },
  },
});

export interface Viewer {
  /** Stable id passed to the orchestrator for per-user limits, e.g. "gh:12345". */
  id: string;
  login: string;
  dev?: boolean;
}

/** The signed-in user, a dev stand-in when auth isn't configured outside production, or null. */
export async function viewer(): Promise<Viewer | null> {
  if (!authConfigured) {
    return process.env.NODE_ENV === "production" ? null : { id: "dev", login: "dev", dev: true };
  }
  const s = (await auth()) as (Awaited<ReturnType<typeof auth>> & { ghId?: string; login?: string }) | null;
  if (!s?.ghId) return null;
  return { id: `gh:${s.ghId}`, login: s.login ?? "" };
}

export function isAdmin(v: Viewer | null): boolean {
  if (!v) return false;
  if (v.dev) return true;
  const admins = (process.env.ADMIN_GITHUB_LOGINS ?? "").split(",").map((s) => s.trim().toLowerCase()).filter(Boolean);
  return admins.includes(v.login.toLowerCase());
}
