import { Elysia } from "elysia";
import { BACKEND_ROUTES } from "../../protocol/constants";
import { identityQuerySchema, stopRequestSchema } from "./model";
import type { BackendService } from "./service";

export function backendController(service: BackendService) {
  return new Elysia({ normalize: false })
    .get(BACKEND_ROUTES.identity, ({ query }) => service.identify(query.nonce), {
      query: identityQuerySchema,
    })
    .get(BACKEND_ROUTES.status, () => service.status())
    .post(
      BACKEND_ROUTES.stop,
      async ({ body }) => {
        const result =
          body?.ifIdle === true
            ? await service.tryBeginIdleStop()
            : { state: "accepted" as const, status: service.beginStop() };
        if (result.state === "deferred") return result;
        // Schedule shutdown after the HTTP response; the service makes it idempotent.
        setTimeout(() => {
          void service.stop();
        }, 0);
        return result.status;
      },
      { body: stopRequestSchema },
    );
}
