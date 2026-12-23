"use client";

import Link from "next/link";
import { SignOutButton } from "./SignOutButton";
import { useMenu } from "./use-menu";
import { ADMIN_LINKS, LEGAL_LINKS } from "@/lib/nav";

interface MobileMenuProps {
  signedIn?: boolean;
  /** Add the admin links (only ever true for admins; the admin pages check again). */
  isAdmin?: boolean;
}

/** The ☰ button in the top bar. Opaque card so text stays readable over any page. */
export function MobileMenu({ signedIn, isAdmin = false }: MobileMenuProps) {
  const { open, toggle, ref, buttonRef } = useMenu();

  const links = signedIn
    ? [{ href: "/settings", label: "Settings" }, ...(isAdmin ? ADMIN_LINKS : []), ...LEGAL_LINKS]
    : [
        { href: "/sign-in", label: "Sign in" },
        { href: "/about", label: "About" },
        { href: "/help", label: "Help" },
        ...LEGAL_LINKS,
      ];

  return (
    <div className="relative" ref={ref}>
      <button
        ref={buttonRef}
        type="button"
        className="btn btn-ghost px-3"
        onClick={toggle}
        aria-expanded={open}
        aria-haspopup="true"
        aria-label="Menu"
      >
        <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" aria-hidden="true">
          <path d="M4 7h16M4 12h16M4 17h16" />
        </svg>
      </button>
      {open && (
        <div className="popover absolute right-0 top-full mt-1 min-w-[180px]">
          {links.map((l) => (
            <Link key={l.href} href={l.href} className="menu-item">
              {l.label}
            </Link>
          ))}
          {signedIn && <SignOutButton className="menu-item" />}
        </div>
      )}
    </div>
  );
}
