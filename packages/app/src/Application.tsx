import { useState } from "react";
import { getRequestedPathState } from "./app-navigation";
import { preloadComparison } from "./comparison-bootstrap";
import { deferredComponent } from "./deferred-component";

const Comparison = deferredComponent(
  async () => ({
    default: (await import("./ComparisonReview")).ComparisonReview,
  }),
  "review",
  true,
);
const Documents = deferredComponent(
  async () => ({ default: (await import("./App")).App }),
  "document",
  true,
);
const RetiredSession = deferredComponent(
  async () => ({
    default: (await import("./NewDocumentDialog")).RetiredSessionNotice,
  }),
  "document",
  true,
);

export function Application() {
  const [route] = useState(() => {
    const query = new URLSearchParams(window.location.search);
    const id = query.get("comparison");
    if (id) {
      const initialReview = preloadComparison(id);
      // The request runs while the route downloads. Its consumer shows errors;
      // attaching a handler now avoids an unhandled rejection during that gap.
      void initialReview.catch(() => {});
      return { id, initialReview };
    }
    const linkedPath = getRequestedPathState().rawPath;
    if (linkedPath) return { id: "document", linkedPath };
    return query.has("session") ? { retired: true as const } : null;
  });
  if (route && "retired" in route) return <RetiredSession />;
  return route ? <Comparison {...route} /> : <Documents />;
}
