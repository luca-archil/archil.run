import Link from "next/link";
import { authConfigured, isAdmin, signIn, signOut, viewer } from "@/auth";

export async function UserMenu() {
  const v = await viewer();
  return (
    <div className="flex items-center gap-4 text-xs">
      {isAdmin(v) && (
        <Link href="/admin" className="text-stone-400 hover:text-white">
          Admin
        </Link>
      )}
      {!authConfigured ? (
        <span className="rounded bg-amber-500/10 px-2 py-0.5 text-amber-300/80">{v?.dev ? "dev mode · no sign-in" : "sign-in not configured"}</span>
      ) : v ? (
        <form
          action={async () => {
            "use server";
            await signOut();
          }}
        >
          <span className="text-stone-400">@{v.login}</span>{" "}
          <button className="text-stone-500 hover:text-white">Sign out</button>
        </form>
      ) : (
        <form
          action={async () => {
            "use server";
            await signIn("github");
          }}
        >
          <button className="rounded bg-white px-3 py-1 font-medium text-black hover:bg-stone-200">Sign in with GitHub</button>
        </form>
      )}
    </div>
  );
}
