use crate::json_io::write_json_atomic;
use crate::services::notes::{default_config_dir, AppError};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ExternalFileHistoryEntry {
    pub path: String,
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
                },
                ExternalFileHistoryEntry {
                    path: "/home/u/b.txt".into(),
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
            }],
            last_selected: Some("D:\\Notes\\a.md".into()),
        };
        save(&path, &history).expect("save over corrupt history");
        assert_eq!(load(&path).expect("reload history"), history);
    }
}
