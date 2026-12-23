import { BRAND } from "@/lib/constants";
import { controller } from "@/lib/legal-content";

/**
 * Who sends the updates and where they are, for the last line of every email. It comes from the same place as the legal
 * pages (run Shipyard's legal-generate to fill it in). Empty until an address is known.
 */
export const postalAddress = controller.address.trim()
  ? [controller.name.trim() || BRAND.name, controller.address.trim(), controller.country.trim()].filter(Boolean).join(", ")
  : "";
