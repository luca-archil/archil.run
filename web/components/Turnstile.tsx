"use client";

import { useEffect, useRef } from "react";

declare global {
  interface Window {
    turnstile?: {
      render(el: HTMLElement, opts: { sitekey: string; callback: (t: string) => void; "expired-callback"?: () => void; theme?: string; size?: string }): string;
      reset(id?: string): void;
      remove(id: string): void;
    };
  }
}

const SITE_KEY = process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY;
export const turnstileEnabled = !!SITE_KEY;

/** Cloudflare Turnstile widget. Renders nothing when no site key is configured (dev). */
export function Turnstile({ onToken }: { onToken: (t: string | null) => void }) {
  const el = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!SITE_KEY || !el.current) return;
    let id: string | undefined;
    const render = () => {
      if (!window.turnstile || !el.current || id) return;
      id = window.turnstile.render(el.current, {
        sitekey: SITE_KEY,
        theme: "dark",
        size: "flexible",
        callback: (t) => onToken(t),
        "expired-callback": () => onToken(null),
      });
    };
    if (window.turnstile) render();
    else {
      const s = document.createElement("script");
      s.src = "https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit";
      s.async = true;
      s.onload = render;
      document.head.appendChild(s);
    }
    return () => {
      if (id && window.turnstile) window.turnstile.remove(id);
    };
  }, [onToken]);
  if (!SITE_KEY) return null;
  return <div ref={el} className="mt-4 w-[300px]" />;
}
