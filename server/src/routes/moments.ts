// Reading stored moments. No route writes one: extraction is off and the
// hand-curated POST is retired (SAA-370 step 3). Moments stored before then,
// hand-curated ones included, stay readable here and through search_moments.

import { Router } from "express";
import { accessOf } from "../access/authenticate.js";
import { logAccess, logSearchAccess } from "../lib/access-line.js";
import { asyncHandler, parseQuery, uuidParam } from "../lib/http.js";
import { getMoment, searchMoments, searchMomentsQuerySchema } from "../services/search-moments.js";

export const momentsRouter = Router({ mergeParams: true });
// An id that is not a UUID names no moment: the same 404 as one that names nothing.
momentsRouter.param("id", uuidParam("moment_not_found"));

momentsRouter.get(
  "/",
  asyncHandler(async (req, res) => {
    const ctx = accessOf(req);
    const query = parseQuery(searchMomentsQuerySchema, req);
    const result = await searchMoments(ctx, query);
    logSearchAccess(ctx.memberId, "moments.search", result);
    res.json(result);
  }),
);

momentsRouter.get(
  "/:id",
  asyncHandler(async (req, res) => {
    const ctx = accessOf(req);
    const result = await getMoment(ctx, req.params.id);
    logAccess(ctx.memberId, "moment", result.moment.recordingId);
    res.json(result);
  }),
);
