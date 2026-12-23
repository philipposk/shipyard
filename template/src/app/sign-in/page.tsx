import type { Metadata } from "next";
import { pageMetadata } from "@/lib/page-metadata";
import { SignInForm, type SignInMode } from "./sign-in-form";

type Query = Record<string, string | string[] | undefined>;
const one = (value: string | string[] | undefined) => (typeof value === "string" ? value : null);

/** `/sign-in?mode=signup` opens the sign-up form, `?mode=forgot` the password reset. */
function modeOf(query: Query): SignInMode {
  return query.mode === "signup" || query.mode === "forgot" ? query.mode : "signin";
}

const TITLES: Record<SignInMode, string> = { signin: "Sign in", signup: "Sign up", forgot: "Reset your password" };

export async function generateMetadata({ searchParams }: { searchParams: Promise<Query> }): Promise<Metadata> {
  return pageMetadata({ title: TITLES[modeOf(await searchParams)], path: "/sign-in" });
}

// The address is read here, on the server, so the form is in the page that is sent and not only once the scripts have loaded.
export default async function SignInPage({ searchParams }: { searchParams: Promise<Query> }) {
  const query = await searchParams;
  return <SignInForm key={modeOf(query)} initialMode={modeOf(query)} nextParam={one(query.next)} errorCode={one(query.error)} />;
}
