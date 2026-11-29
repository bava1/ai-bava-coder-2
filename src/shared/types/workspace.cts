export interface DirectoryPage {
  entries: { path: string; type: 'file' | 'directory' }[];
  truncated: boolean;
}

export interface FilePage {
  path: string;
  lines: { line: number; text: string; truncated?: boolean }[];
  nextLine: number | null;
}

export type WorkspaceState =
  | { status: 'empty' }
  | { status: 'ready' | 'unavailable'; path: string; name: string };
