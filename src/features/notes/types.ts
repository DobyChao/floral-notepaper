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
  // 归入的分类，"" 表示未归类；随打开记录一起持久化，不移动磁盘文件
  category: string;
  // 运行时探测结果，不持久化：文件在原路径上找不到时为 true
  missing?: boolean;
}

export interface ExternalFileHistoryEntry {
  path: string;
  // 只在已归类时出现，与后端 skip_serializing_if 的约定一致
  category?: string;
}

export interface ExternalFileHistory {
  files: ExternalFileHistoryEntry[];
  lastSelected: string | null;
}
