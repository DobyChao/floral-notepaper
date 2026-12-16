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

/** 外部文件自身的修改 / 创建时间（Unix epoch 毫秒），来自 external_file_times 命令 */
export interface ExternalFileTimes {
  modifiedAt: number;
  // 平台或文件系统不支持创建时间时为 null（Linux 取决于内核和文件系统）
  createdAt: number | null;
}

export interface ExternalFile {
  id: string;
  title: string;
  filePath: string;
  // 归入的分类，"" 表示未归类；随打开记录一起持久化，不移动磁盘文件
  category: string;
  // 运行时探测结果，不持久化：文件在原路径上找不到时为 true
  missing?: boolean;
  // 运行时探测结果，不持久化：未探测或探测失败时为 undefined。
  // 约束：times 有值时一定没有 missing 标记，missing 时一定没有 times
  times?: ExternalFileTimes;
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
