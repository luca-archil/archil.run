"use client";

import { useRouter } from "next/navigation";
import { useState } from "react";

const RE = /^(?:https?:\/\/)?(?:www\.)?(?:github\.com\/)?([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+?)(?:\.git)?(?:[/?#].*)?$/;

export function RepoInput() {
  const router = useRouter();
  const [value, setValue] = useState("");
  const [err, setErr] = useState("");
  return (
    <form
      onSubmit={(e) => {
        e.preventDefault();
        const m = value.trim().match(RE);
        if (!m) return setErr("Paste a GitHub URL like github.com/owner/repo");
        router.push(`/gh/${m[1]}/${m[2]}`);
      }}
      className="w-full max-w-2xl"
    >
      <div className="flex overflow-hidden rounded-lg border border-white/15 bg-black/40 focus-within:border-run/60">
        <span className="hidden items-center pl-4 font-mono text-sm text-stone-500 sm:flex">github.com/</span>
        <input
          autoFocus
          value={value}
          onChange={(e) => {
            setValue(e.target.value);
            setErr("");
          }}
          placeholder="owner/repo"
          spellCheck={false}
          className="min-w-0 flex-1 bg-transparent px-3 py-4 font-mono text-base text-white outline-none placeholder:text-stone-600 sm:pl-0.5"
        />
        <button className="bg-run px-6 font-medium text-black hover:bg-green-400 cursor-pointer transition-colors">Run</button>
      </div>
      {err && <p className="mt-2 text-sm text-red-300">{err}</p>}
    </form>
  );
}
