import "server-only";
import { createSupabaseAdmin } from "@/lib/admin";
import { removeUserFilesWith } from "@/lib/account/user-files-core.mjs";

/** Deletes one person's files from the listed storage buckets (see USER_FILE_BUCKETS). Part of "delete my account". */
export async function removeUserFiles(userId: string, buckets: string[]): Promise<void> {
  if (buckets.length > 0) await removeUserFilesWith(createSupabaseAdmin().storage, userId, buckets);
}
