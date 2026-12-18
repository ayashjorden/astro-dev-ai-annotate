import type { ChangeSummary } from "./types.js";

export interface ReviewRef {
  changeId: string;
  /** Earlier changes to the same passage that this change refined. */
  supersedes?: string[];
}

/**
 * Change IDs superseded by an edit that refined `refinedIds`, including the
 * rounds those changes had themselves superseded.
 */
export function collectSuperseded(
  refinedIds: string[],
  reviews: ReviewRef[]
): string[] {
  const out = new Set<string>();
  for (const id of refinedIds) {
    out.add(id);
    const earlier = reviews.find((r) => r.changeId === id);
    for (const older of earlier?.supersedes ?? []) out.add(older);
  }
  return Array.from(out);
}

/**
 * Reviews left after accepting `changeId`. Earlier rounds it superseded are
 * accepted too, unless `isVisibleElsewhere` reports that they also changed
 * passages outside the accepted one, which still need their own review.
 */
export function remainingAfterAccept<T extends ReviewRef>(
  reviews: T[],
  changeId: string,
  isVisibleElsewhere: (review: T) => boolean
): T[] {
  const accepted = reviews.find((r) => r.changeId === changeId);
  const superseded = new Set(accepted?.supersedes ?? []);
  return reviews.filter((r) => {
    if (r.changeId === changeId) return false;
    return !superseded.has(r.changeId) || isVisibleElsewhere(r);
  });
}

export interface EditedReviewItem extends ReviewRef {
  jobId?: string;
  annotationIds: string[];
  serverRunId?: string;
  selector?: string;
  file?: string;
  line?: number;
  originalText: string;
  replacementText?: string;
  comment: string;
}

const PENDING_PREFIX = "pending:";

/** Provisional ID of a review whose edit has not reported its changes yet. */
export function pendingReviewId(annotationId: string): string {
  return `${PENDING_PREFIX}${annotationId}`;
}

export function isPendingReview(review: ReviewRef): boolean {
  return review.changeId.startsWith(PENDING_PREFIX);
}

/** Turn a finished job's changes into reviews, using its provisional entries. */
export function buildChangeReviews(
  changes: ChangeSummary[],
  provisional: EditedReviewItem[],
  serverRunId: string
): EditedReviewItem[] {
  return changes.map((c) => {
    const linked = provisional.filter((p) =>
      p.annotationIds.some((id) => c.annotationIds.includes(id))
    );
    return {
      changeId: c.changeId,
      jobId: c.jobId,
      annotationIds: c.annotationIds,
      serverRunId,
      selector: linked.length === 1 ? linked[0].selector : undefined,
      file: c.file,
      line: c.line,
      originalText: c.originalText,
      replacementText: c.replacementText,
      comment:
        linked.length > 0
          ? linked.map((p) => p.comment).join(" · ")
          : `Other change in ${c.file}`,
      supersedes: Array.from(
        new Set(linked.flatMap((p) => p.supersedes ?? []))
      ),
    };
  });
}

/**
 * Settle provisional reviews left behind when the page reloaded before the
 * submit response arrived. Finished jobs are swapped in, running ones stay
 * pending, and edits that failed or changed nothing are dropped. Entries from
 * an earlier server run are kept, since their outcome is no longer known.
 */
export function reconcilePendingReviews(
  reviews: EditedReviewItem[],
  status: {
    serverRunId: string;
    activeAnnotationIds: string[];
    jobs: Array<{ annotationIds: string[]; changes: ChangeSummary[] }>;
  }
): EditedReviewItem[] {
  const pending = reviews.filter(
    (r) => isPendingReview(r) && r.serverRunId === status.serverRunId
  );
  if (pending.length === 0) return reviews;

  const isActive = (r: EditedReviewItem) =>
    r.annotationIds.some((id) => status.activeAnnotationIds.includes(id));
  const known = new Set(reviews.map((r) => r.changeId));
  const recovered = status.jobs.flatMap((job) => {
    const provisional = pending.filter((r) =>
      r.annotationIds.some((id) => job.annotationIds.includes(id))
    );
    if (provisional.length === 0) return [];
    return buildChangeReviews(
      job.changes.filter((c) => !known.has(c.changeId)),
      provisional,
      status.serverRunId
    );
  });
  return [
    ...reviews.filter((r) => !pending.includes(r) || isActive(r)),
    ...recovered,
  ];
}
