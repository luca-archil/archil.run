import Image from "next/image";

/** The archil.run logo (public/logo.png, from public/brand/archil-run-logo.png). */
export function RunLogo({ size, className, alt = "" }: { size: number; className?: string; alt?: string }) {
  return <Image src="/logo.png" width={size} height={size} alt={alt} className={className} priority={size >= 20} />;
}
