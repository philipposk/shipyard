import type { MetadataRoute } from "next";
import { SITE_URL, SITE_PRIVATE } from "@/lib/constants";

/** Every public page a search engine should show. Add your own public pages here. */
const PAGES = ["/", "/about", "/help", "/privacy", "/terms"];

// No "last changed" date: the build does not know it, and search engines stop trusting dates that are always today.
export default function sitemap(): MetadataRoute.Sitemap {
  if (SITE_PRIVATE) return [];
  return PAGES.map((page) => ({ url: page === "/" ? SITE_URL : `${SITE_URL}${page}` }));
}
