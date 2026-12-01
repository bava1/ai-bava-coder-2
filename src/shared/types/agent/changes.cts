/** File change batches and coding history records. */
export type ChangeOperation = 'create' | 'replace' | 'replace_fragment' | 'remove';

export interface DiffLine {
  kind: 'same' | 'added' | 'removed';
  text: string;
}

export interface FilePreview {
  path: string;
  operation: 'create' | 'replace' | 'remove';
  originalHash: string | null;
  diff: DiffLine[];
}

export type FileEdit = {
  path: string;
  before: string | null;
  after: string | null;
  originalHash: string | null;
};

export interface ChangeBatch {
  identity: string;
  phase: 'prepared' | 'applied' | 'undoing' | 'undone';
  edits: FileEdit[];
}

export interface CodingRecord {
  id: string;
  workspace: string;
  at: number;
  prompt: string;
  status: 'running' | 'completed' | 'partial' | 'stopped' | 'error';
  actions: string[];
  batch?: ChangeBatch;
  earlierBatches?: ChangeBatch[];
}

export type HistorySummary = Omit<CodingRecord, 'batch' | 'earlierBatches'> & {
  recovery?: ChangeBatch['phase'];
  paths: string[];
};
