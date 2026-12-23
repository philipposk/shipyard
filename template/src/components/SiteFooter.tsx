import Link from "next/link";
import { LEGAL_LINKS } from "@/lib/nav";

/** One quiet line under every public page. Google asks for a privacy link on the home page before it approves Google sign-in. */
export function SiteFooter() {
  return (
    <footer className="site-footer">
      {LEGAL_LINKS.map((l) => (
        <Link key={l.href} href={l.href}>
          {l.label}
        </Link>
      ))}
    </footer>
  );
}
