export type RelayStage = "thinking" | "reading" | "editing" | "done" | "error";

export interface AnnotationItem {
  id: string;
  selector: string;
  tagName: string;
  selectedText?: string;
  text: string;
  context: string;
  route: string;
  comment: string;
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
