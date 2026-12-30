import { PREDICT_ORDER_STAGE_CATALOG, PREDICT_FUNDING_STAGE_CATALOG, validatePredictLifecycle } from "./deepbook/predictFundingReview.js";
import {
  DEEPBOOK_SWAP_REVIEW_LIFECYCLE_STAGE_CATALOG_ID,
  validateDeepbookSwapReviewLifecycle
} from "./deepbook/deepbookReviewLifecycle.js";
import { createAdapterLifecycleValidator } from "../core/action/adapterLifecycleValidation.js";

export const validateSupportedAdapterLifecycle = createAdapterLifecycleValidator({
  [PREDICT_ORDER_STAGE_CATALOG]: validatePredictLifecycle,
  [PREDICT_FUNDING_STAGE_CATALOG]: validatePredictLifecycle,
  [DEEPBOOK_SWAP_REVIEW_LIFECYCLE_STAGE_CATALOG_ID]: validateDeepbookSwapReviewLifecycle
});
