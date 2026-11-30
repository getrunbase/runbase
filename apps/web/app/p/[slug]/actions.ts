"use server";

import { revalidatePath } from "next/cache";
import { AppError } from "@getrunbase/core/app-error";
import { READ_METHODS } from "@getrunbase/core/components";
import { pagesService } from "@getrunbase/core/pages";
import { publicPagesService } from "@getrunbase/core/pages/public";
import { z } from "zod";
import { actionError, runAction } from "@/lib/action-error";
import { id as idSchema, parseInput } from "@/lib/action-input";
import { assertShot, getTenant } from "@/lib/tenant";
import { pageUser } from "./user";

const pageId = idSchema;
const draftFlag = z.boolean();
// Telemetry: oversized text is cut, not refused.
const errorInput = z.object({
  message: z.coerce.string().transform((v) => v.slice(0, 10_000)),
  stack: z
    .unknown()
    .transform((v) => (typeof v === "string" ? v.slice(0, 50_000) : undefined)),
});

// SDK call relayed from the iframe; capture: reads only (the rest is
// simulated). Error returned as a value: Next hides thrown messages.
export async function callPage(id: string, call: unknown, draft = false) {
  try {
    parseInput(pageId, id);
    parseInput(draftFlag, draft);
    const { session, ctx, shot } = await getTenant({ shot: true });
    assertShot(shot, id);
    const method = (call as { method?: unknown } | null)?.method;
    // `call("functionName", input)`: same checks as a visitor call, under
    // the member session; capture simulates functions with side effects.
    if (method === "fn") {
      const args = (call as { args?: { name?: unknown; input?: unknown } })
        .args;
      const result = await publicPagesService.memberCall(
        ctx,
        id,
        args?.name,
        args?.input,
        { draft, simulate: Boolean(shot) },
      );
      return { ok: true as const, result };
    }
    if (shot && !READ_METHODS.includes(String(method)))
      return { ok: true as const, result: { simulated: true } };
    const result = await pagesService.call(ctx, id, call, {
      draft,
      user: pageUser(session.user),
    });
    return { ok: true as const, result };
  } catch (e) {
    // Unexpected errors (bugs) are logged before being turned into a value:
    // otherwise nothing keeps a trace of them.
    if (!(e instanceof AppError))
      console.error("page call failed", { page: id }, e);
    return { ok: false as const, error: actionError(e) };
  }
}

// Iframe runtime error, read by the page.errors MCP tool.
// Also accepted during capture (page.screenshot): telemetry, not a mutation.
export async function reportPageError(
  id: string,
  error: { message: string; stack?: string },
  draft = false,
) {
  return runAction(async () => {
    parseInput(pageId, id);
    parseInput(draftFlag, draft);
    const { message, stack } = parseInput(errorInput, error);
    const { ctx, shot } = await getTenant({ shot: true, pages: true });
    assertShot(shot, id);
    await pagesService.reportError(ctx, id, { draft, message, stack });
  });
}

// Draft and history (builders: write scope checked by the core).
export async function publishPage(id: string) {
  return runAction(async () => {
    parseInput(pageId, id);
    const { ctx } = await getTenant();
    await pagesService.publish(ctx, id);
    revalidatePath(`/p/${id}`);
  });
}
export async function discardDraft(id: string) {
  return runAction(async () => {
    parseInput(pageId, id);
    const { ctx } = await getTenant();
    await pagesService.discard(ctx, id);
    revalidatePath(`/p/${id}`);
  });
}
export async function pageHistory(id: string) {
  return runAction(async () => {
    parseInput(pageId, id);
    const { ctx } = await getTenant();
    return (await pagesService.versions(ctx, id)).map((v) => ({
      version: v.version,
      createdAt: v.createdAt,
    }));
  });
}
export async function restorePage(id: string, version: number) {
  return runAction(async () => {
    parseInput(pageId, id);
    parseInput(z.number().int().positive(), version);
    const { ctx } = await getTenant();
    await pagesService.restore(ctx, id, version);
    revalidatePath(`/p/${id}`);
  });
}
