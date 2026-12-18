export type RelayStage = "thinking" | "reading" | "editing" | "done" | "error";

/** The AI edit a follow-up annotation is refining. */
export interface PreviousEdit {
  /** Source text before that edit (empty when the edit only added content). */
  originalText: string;
  /** What the user asked for in that edit. */
  comment: string;
}

export interface AnnotationItem {
  id: string;
  selector: string;
  tagName: string;
  selectedText?: string;
  /** Absolute or project-relative source file from Astro's `data-astro-source-file` dev attribute (hint only). */
  sourceFile?: string;
  text: string;
  context: string;
  route: string;
  comment: string;
  /** Set when the user asked for another edit to a passage the AI already changed. */
  previousEdit?: PreviousEdit;
  createdAt: string;
}

export interface AnnotationBatch {
  projectRoot: string;
  route: string;
  annotations: AnnotationItem[];
}

export interface RelayProgressEvent {
  stage: RelayStage;
  message: string;
  file?: string;
  jobId?: string;
  timestamp: number;
}

export interface RelayResult {
  ok: boolean;
  summary: string;
  editedFiles?: string[];
  error?: string;
}

export interface RelayAdapter {
  name: string;
  run(
    batch: AnnotationBatch,
    emit: (event: RelayProgressEvent) => void
  ): Promise<RelayResult>;
}

export type ChangeKind = "hunk" | "created" | "deleted";

export interface ChangeSummary {
  changeId: string;
  jobId: string;
  kind: ChangeKind;
  file: string;
  line: number;
  originalText: string;
  replacementText: string;
  annotationIds: string[];
  reverted: boolean;
}

export interface RevertConflict {
  changeId: string;
  file: string;
  line: number;
  reason: string;
}

export interface RevertRequest {
  /** Revert a single diff change (`chg_...`). */
  changeId?: string;
  /** Revert all changes attributed to one annotation (`ann_...`). */
  annotationId?: string;
  /** Revert all changes from a relay job (`job_...`). */
  jobId?: string;
  /** When combined with `jobId`, revert only unattributed ("other") changes in that job. */
  unattributedOnly?: boolean;
  /** Backwards-compatible ID selector (`chg_...`, `job_...`, or `annotationId`). */
  id?: string;
}

export interface AstroDevAiAnnotateTheme {
  /** Primary accent color (auto-detected from parent Astro stylesheet if omitted). */
  accent?: string;
  /** Complementary color for original-text badge (auto-derived via +180deg hue if omitted). */
  complement?: string;
}

export interface AstroDevAiAnnotateOptions {
  /**
   * Pluggable backend relay that receives annotation batches and streams progress.
   * Defaults to `mockRelay()` if omitted.
   */
  relay?: RelayAdapter;
  /**
   * Dev-server route prefix for SSE and submit endpoints.
   * Defaults to "/__astro_ai_annotate".
   */
  endpointPrefix?: string;
  /**
   * Optional theme overrides; defaults to auto-detecting the parent Astro project's colors.
   */
  theme?: AstroDevAiAnnotateTheme;
}
