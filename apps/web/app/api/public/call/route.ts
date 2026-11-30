import { publicCallHandler } from "@/lib/public-gateway";

// Public page gateway (#203): anonymous, never reads the session.
export const POST = publicCallHandler();
