import { describe, expect, it } from "vitest";
import { defaultFormatPrompt } from "./relays.js";
import {
  collectSuperseded,
  reconcilePendingReviews,
  remainingAfterAccept,
} from "./reviews.js";
import type { AnnotationItem, ChangeSummary } from "./types.js";

const annotation: AnnotationItem = {
  id: "ann_1",
  selector: "p",
  tagName: "p",
  text: "Current text",
  context: "",
  route: "/post",
  comment: "Closer to the original",
  createdAt: "2026-01-01T00:00:00.000Z",
};

const promptFor = (item: AnnotationItem) =>
  defaultFormatPrompt({
    projectRoot: "/p",
    route: "/post",
    annotations: [item],
  });

describe("refining an AI edit", () => {
  it("gives the agent the earlier text and request", () => {
    const prompt = promptFor({
      ...annotation,
      previousEdit: { originalText: 'Old "text"', comment: "Tighten this" },
    });
    expect(prompt).toContain('Text before the previous edit: "Old \\"text\\""');
    expect(prompt).toContain('Previous request: "Tighten this"');
    expect(prompt).toContain("Requested edit: Closer to the original");
  });

  it("says so when the previous edit only added content", () => {
    const prompt = promptFor({
      ...annotation,
      previousEdit: { originalText: "", comment: "Add an example" },
    });
    expect(prompt).toContain("(none, the edit added new content)");
  });

  it("leaves ordinary annotations unchanged", () => {
    expect(promptFor(annotation)).not.toContain("previous edit");
  });
});

describe("accepting a refined edit", () => {
  const round1 = { changeId: "chg_1" };
  const round2 = { changeId: "chg_2", supersedes: ["chg_1"] };
  const other = { changeId: "chg_other" };

  it("collects every earlier round", () => {
    expect(collectSuperseded(["chg_2"], [round1, round2])).toEqual([
      "chg_2",
      "chg_1",
    ]);
    expect(collectSuperseded([], [round1])).toEqual([]);
  });

  it("clears earlier rounds but keeps unrelated changes", () => {
    expect(
      remainingAfterAccept([round1, other, round2], "chg_2", () => false)
    ).toEqual([other]);
  });

  it("keeps an earlier round that still covers other passages", () => {
    expect(remainingAfterAccept([round1, round2], "chg_2", () => true)).toEqual(
      [round1]
    );
  });

  it("accepting an earlier round leaves the later one", () => {
    expect(
      remainingAfterAccept([round1, round2], "chg_1", () => false)
    ).toEqual([round2]);
  });
});

describe("recovering from a page reload during an edit", () => {
  const pending = {
    changeId: "pending:ann_1",
    annotationIds: ["ann_1"],
    serverRunId: "srv_1",
    selector: "h1",
    originalText: "Old title",
    comment: "Improve",
    supersedes: ["chg_0"],
  };
  const change: ChangeSummary = {
    changeId: "chg_1",
    jobId: "job_1",
    kind: "hunk",
    file: "src/content/post.md",
    line: 5,
    originalText: "title: Old title",
    replacementText: "title: New title",
    annotationIds: ["ann_1"],
    reverted: false,
  };
  const idle = { serverRunId: "srv_1", activeAnnotationIds: [], jobs: [] };

  it("swaps in the finished job's changes", () => {
    const [review, ...rest] = reconcilePendingReviews([pending], {
      ...idle,
      jobs: [{ annotationIds: ["ann_1"], changes: [change] }],
    });
    expect(rest).toEqual([]);
    expect(review).toMatchObject({
      changeId: "chg_1",
      file: "src/content/post.md",
      selector: "h1",
      comment: "Improve",
      supersedes: ["chg_0"],
    });
  });

  it("keeps running edits and drops ones that changed nothing", () => {
    expect(
      reconcilePendingReviews([pending], {
        ...idle,
        activeAnnotationIds: ["ann_1"],
      })
    ).toEqual([pending]);
    expect(reconcilePendingReviews([pending], idle)).toEqual([]);
  });

  it("keeps entries from an earlier server run", () => {
    expect(
      reconcilePendingReviews([pending], { ...idle, serverRunId: "srv_2" })
    ).toEqual([pending]);
  });
});
