import NextAuth from "next-auth";
import GitHub from "next-auth/providers/github";
import { authConfiguredIn, isAdminIn, unauthenticatedViewer, type Viewer } from "@/src/core/dev-viewer";

export type { Viewer };

/**
 * True when GitHub OAuth is configured. Without it, an isolated local dev instance (local-file state) runs anonymously;
 * anything else, including dev pointed at a state disk, refuses sessions and admin (src/core/dev-viewer.ts).
 */
export const authConfigured = authConfiguredIn(process.env);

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

/** The signed-in user, the dev stand-in on an isolated local instance without sign-in, or null. */
export async function viewer(): Promise<Viewer | null> {
  if (!authConfigured) return unauthenticatedViewer();
  const s = (await auth()) as (Awaited<ReturnType<typeof auth>> & { ghId?: string; login?: string }) | null;
  if (!s?.ghId) return null;
  return { id: `gh:${s.ghId}`, login: s.login ?? "" };
}

export const isAdmin = (v: Viewer | null): boolean => isAdminIn(v);
