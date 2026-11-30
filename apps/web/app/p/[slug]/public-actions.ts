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

// Current URL token, to copy the link again (admin only, checked by the
// core). null: not public, or a token issued before tokens were stored.
export async function publicLinkToken(id: string) {
  return runAction(async () => {
    parseInput(idSchema, id);
    const { ctx } = await getTenant();
    const status = await publicPagesService.status(ctx, id);
    if (!status.enabled || !status.hasToken)
      return { token: null, legacy: false };
    const token = await publicPagesService.token(ctx, id);
    return { token, legacy: token === null };
  });
}

// Opens the page (or rotates its URL). The token comes back only when a new
// one was generated; it is stored hashed and sealed (publicLinkToken).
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
