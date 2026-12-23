import "server-only";
import { headers } from "next/headers";
import { isPhoneAppAgent } from "./checkout-core.mjs";

/** True for requests from the iPhone or Android app (Shipyard's phone shell adds its name to the browser's own). */
export async function inPhoneApp(): Promise<boolean> {
  return isPhoneAppAgent((await headers()).get("user-agent"));
}
