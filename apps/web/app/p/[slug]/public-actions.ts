"use server";
// Public access of a page (#203): admin only, enforced by the core
// (publicPagesService requires the admin scope).
import { revalidatePath } from "next/cache";
import { publicPagesService } from "@getrunbase/core/pages/public";
import { runAction } from "@/lib/action-error";
import { id as idSchema, parseInput } from "@/lib/action-input";
import { getTenant } from "@/lib/tenant";

export async function publicStatus(id: string) {
  return runAction(async () => {
    parseInput(idSchema, id);
    const { ctx } = await getTenant();
    return publicPagesService.status(ctx, id);
  });
}

// Opens the page (or rotates its URL). The token comes back only when a new
// one was generated: it is shown once, only its hash is stored.
export async function enablePublic(id: string, rotate = false) {
  return runAction(async () => {
    parseInput(idSchema, id);
    const { ctx } = await getTenant();
    const r = await publicPagesService.enable(ctx, id, { rotate: !!rotate });
    revalidatePath(`/p/${id}`);
    return r;
  });
}

// Kill switch: the URL stops answering but is kept for a later reopen.
export async function disablePublic(id: string) {
  return runAction(async () => {
    parseInput(idSchema, id);
    const { ctx } = await getTenant();
    await publicPagesService.disable(ctx, id);
    revalidatePath(`/p/${id}`);
  });
}

// Revokes the URL for good: a later activation issues a new one.
export async function revokePublic(id: string) {
  return runAction(async () => {
    parseInput(idSchema, id);
    const { ctx } = await getTenant();
    await publicPagesService.revoke(ctx, id);
    revalidatePath(`/p/${id}`);
  });
}
