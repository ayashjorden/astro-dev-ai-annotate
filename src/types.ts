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
}
