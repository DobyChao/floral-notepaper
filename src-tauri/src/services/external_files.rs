use crate::json_io::write_json_atomic;
use crate::services::notes::{default_config_dir, AppError};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalFileHistoryEntry {
    pub path: String,
    /// 归入的分类；未归类为 None，序列化时省略该键。只记对应关系，不移动磁盘文件
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub category: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalFileHistory {
    #[serde(default)]
    pub files: Vec<ExternalFileHistoryEntry>,
    #[serde(default)]
    pub last_selected: Option<String>,
}

pub fn default_history_path() -> Result<PathBuf, AppError> {
    Ok(default_config_dir()?.join("external-files.json"))
}

/// 读取外部文件打开历史。文件不存在时返回空历史且不创建文件；
/// 内容损坏时打日志并返回空历史（可再生的界面状态，交给下一次保存覆盖）。
pub fn load(path: &Path) -> Result<ExternalFileHistory, AppError> {
    if !path.exists() {
        return Ok(ExternalFileHistory::default());
    }
    let raw = std::fs::read_to_string(path)?;
    match serde_json::from_str::<ExternalFileHistory>(&raw) {
        Ok(history) => Ok(history),
        Err(error) => {
            eprintln!("failed to parse external file history, resetting: {error}");
            Ok(ExternalFileHistory::default())
        }
    }
}

pub fn save(path: &Path, history: &ExternalFileHistory) -> Result<(), AppError> {
    write_json_atomic(path, history)
}

/// 外部文件自身的修改 / 创建时间（Unix epoch 毫秒），供侧栏排序使用。
/// 与打开记录无关，不落盘；「取不到」的判定和 isExternalFilePresent 一致。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ExternalFileTimes {
    pub modified_at: u64,
    /// 平台或文件系统不支持创建时间时为 None（Linux 上取决于内核与文件系统）
    pub created_at: Option<u64>,
}

fn epoch_millis(system_time: std::time::SystemTime) -> u64 {
    system_time
        .duration_since(std::time::UNIX_EPOCH)
        .map(|duration| duration.as_millis() as u64)
        .unwrap_or(0)
}

/// 文件在且能取到修改时间 → Some；不存在、无权限等 → None
pub fn read_times(path: &Path) -> Option<ExternalFileTimes> {
    let metadata = fs::metadata(path).ok()?;
    let modified_at = epoch_millis(metadata.modified().ok()?);
    let created_at = metadata.created().ok().map(epoch_millis);
    Some(ExternalFileTimes {
        modified_at,
        created_at,
    })
}

/// 批量读取时间：结果与输入按下标对齐，单个路径失败返回 None，不影响整批。
/// 调用方（lib.rs 的命令）应放在 spawn_blocking 里执行，断开的网络路径可能很久才返回。
pub fn read_times_batch(paths: &[String]) -> Vec<Option<ExternalFileTimes>> {
    paths
        .iter()
        .map(|path| read_times(Path::new(path)))
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{fs, path::PathBuf};

    fn test_root(name: &str) -> PathBuf {
        let base = std::env::var_os("FLORAL_NOTEPAPER_TEST_TEMP_DIR")
            .map(PathBuf::from)
            .unwrap_or_else(|| std::env::temp_dir().join("floral-notepaper-rust-tests"));
        let root = base.join(name);
        if root.exists() {
            fs::remove_dir_all(&root).expect("remove stale test root");
        }
        fs::create_dir_all(&root).expect("create test root");
        root
    }

    #[test]
    fn missing_file_returns_default_without_creating_it() {
        let root = test_root("external-history-missing");
        let path = root.join("external-files.json");

        let history = load(&path).expect("load missing history");

        assert_eq!(history, ExternalFileHistory::default());
        assert!(!path.exists());
    }

    #[test]
    fn saves_and_loads_with_camel_case_keys() {
        let root = test_root("external-history-roundtrip");
        let path = root.join("external-files.json");
        let history = ExternalFileHistory {
            files: vec![
                ExternalFileHistoryEntry {
                    path: "D:\\Notes\\a.md".into(),
                    category: Some("工作".into()),
                },
                ExternalFileHistoryEntry {
                    path: "/home/u/b.txt".into(),
                    category: None,
                },
            ],
            last_selected: Some("/home/u/b.txt".into()),
        };

        save(&path, &history).expect("save history");
        let raw = fs::read_to_string(&path).expect("read raw history");
        assert!(raw.contains("\"files\""));
        assert!(raw.contains("\"path\""));
        assert!(raw.contains("\"lastSelected\""));
        assert!(!raw.contains("last_selected"));

        let loaded = load(&path).expect("reload history");
        assert_eq!(loaded, history);
    }

    #[test]
    fn missing_fields_fall_back_to_defaults() {
        let root = test_root("external-history-partial");
        let path = root.join("external-files.json");

        fs::write(&path, r#"{"files":[{"path":"a.md"}]}"#).expect("write partial history");
        let history = load(&path).expect("load partial history");
        assert_eq!(history.files.len(), 1);
        assert_eq!(history.files[0].path, "a.md");
        // 第 1 条的旧格式没有 category：读出为未归类
        assert_eq!(history.files[0].category, None);
        assert_eq!(history.last_selected, None);

        fs::write(&path, "{}").expect("write empty object");
        assert_eq!(
            load(&path).expect("load empty object"),
            ExternalFileHistory::default()
        );
    }

    #[test]
    fn corrupt_file_returns_default_and_next_save_overwrites_it() {
        let root = test_root("external-history-corrupt");
        let path = root.join("external-files.json");
        fs::write(&path, "{ broken").expect("write corrupt history");

        assert_eq!(
            load(&path).expect("corrupt history should yield default"),
            ExternalFileHistory::default()
        );

        let history = ExternalFileHistory {
            files: vec![ExternalFileHistoryEntry {
                path: "D:\\Notes\\a.md".into(),
                category: None,
            }],
            last_selected: Some("D:\\Notes\\a.md".into()),
        };
        save(&path, &history).expect("save over corrupt history");
        assert_eq!(load(&path).expect("reload history"), history);
    }

    #[test]
    fn read_times_returns_modified_and_created_for_existing_file() {
        let root = test_root("external-times-existing");
        let path = root.join("note.md");
        fs::write(&path, "hello").expect("write test file");

        let started = std::time::SystemTime::now() - std::time::Duration::from_secs(60);
        let times = read_times(&path).expect("existing file should yield times");

        // 修改时间不早于测试开始前 1 分钟（容差防时钟抖动），且是毫秒精度
        assert!(
            times.modified_at
                >= started
                    .duration_since(std::time::UNIX_EPOCH)
                    .expect("epoch")
                    .as_millis() as u64
        );
        // 创建时间只在平台稳定支持时断言：Linux 取决于内核和文件系统
        #[cfg(any(windows, target_os = "macos"))]
        assert!(
            times.created_at.is_some(),
            "windows/macos should report created_at"
        );
    }

    #[test]
    fn read_times_returns_none_for_missing_path() {
        let root = test_root("external-times-missing");
        let path = root.join("no-such-file.md");
        assert_eq!(read_times(&path), None);
        assert_eq!(read_times(&root.join("no-such-dir").join("x.md")), None);
    }

    #[test]
    fn read_times_batch_aligns_results_with_input_indexes() {
        let root = test_root("external-times-batch");
        let present = root.join("a.md");
        fs::write(&present, "content").expect("write test file");
        let missing = root.join("gone.md");

        let results = read_times_batch(&[
            present.to_string_lossy().to_string(),
            missing.to_string_lossy().to_string(),
            present.to_string_lossy().to_string(),
        ]);

        assert_eq!(results.len(), 3);
        assert!(results[0].is_some());
        assert_eq!(results[1], None);
        assert_eq!(results[2], results[0]);
    }

    #[test]
    fn category_survives_roundtrip_and_none_omits_the_key() {
        let root = test_root("external-history-category");
        let path = root.join("external-files.json");
        let history = ExternalFileHistory {
            files: vec![
                ExternalFileHistoryEntry {
                    path: "D:\\Notes\\a.md".into(),
                    category: Some("工作".into()),
                },
                ExternalFileHistoryEntry {
                    path: "D:\\Notes\\b.txt".into(),
                    category: None,
                },
            ],
            last_selected: None,
        };

        save(&path, &history).expect("save history");
        let raw = fs::read_to_string(&path).expect("read raw history");
        // 已归类的条目落盘带 category，未归类的条目不写这个键
        assert!(raw.contains("\"category\": \"工作\""));
        assert_eq!(raw.matches("category").count(), 1);

        let loaded = load(&path).expect("reload history");
        assert_eq!(loaded, history);
    }
}
