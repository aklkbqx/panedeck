import { Elysia } from "elysia";
import type { AppContext } from "../context";
import { createAuthLoginRoutes } from "./auth-login";
import { createAuthManageRoutes } from "./auth-manage";

export function createAuthRoutes(ctx: AppContext) {
  return new Elysia({ name: "auth-routes" })
    .use(createAuthLoginRoutes(ctx))
    .use(createAuthManageRoutes(ctx));
}
