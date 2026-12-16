export interface NoteMetadata {
  id: string;
  title: string;
  fileName: string;
  category: string;
  createdAt: string;
  updatedAt: string;
  wordCount: number;
  preview: string;
}

export interface Note extends Omit<NoteMetadata, "preview"> {
  content: string;
}

export interface SaveNoteRequest {
  title: string;
  content: string;
  category: string;
}

export interface ExternalFile {
  id: string;
  title: string;
  filePath: string;
  // 运行时探测结果，不持久化：文件在原路径上找不到时为 true
  missing?: boolean;
}

export interface ExternalFileHistoryEntry {
  path: string;
}

export interface ExternalFileHistory {
  files: ExternalFileHistoryEntry[];
  lastSelected: string | null;
}
