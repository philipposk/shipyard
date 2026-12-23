import type { Metadata } from "next";
import { BRAND, SITE_DESCRIPTION } from "@/lib/constants";

interface PageMetadata {
  /** Without the app name: the layout adds it. Leave it out on the home page. */
  title?: string;
  description?: string;
  /** The page's own address, for example "/about". */
  path: string;
}

/**
 * Title, description, share card and address of one public page. Without this, every page that is shared or found
 * by a search engine carries the home page's title and address.
 */
export function pageMetadata({ title, description = SITE_DESCRIPTION, path }: PageMetadata): Metadata {
  const full = title ? `${title} | ${BRAND.name}` : BRAND.name;
  return {
    title: { absolute: full },
    description,
    alternates: { canonical: path },
    openGraph: {
      title: full,
      description,
      url: path,
      siteName: BRAND.name,
      images: [{ url: "/og-image.png", width: 1200, height: 630, alt: BRAND.name }],
      type: "website",
    },
    twitter: { card: "summary_large_image", title: full, description },
  };
}
