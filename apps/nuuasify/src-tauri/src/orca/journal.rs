use super::model::{Config, Job};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    fs::{self, OpenOptions},
    io::Write,
    os::unix::fs::{DirBuilderExt, MetadataExt, OpenOptionsExt},
    path::{Path, PathBuf},
};

#[derive(Clone, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Journal {
    pub version: u32,
    pub revision: u64,
    pub config_revision: u64,
    pub config: Config,
    pub baselines: BTreeMap<String, u64>,
    pub seen: BTreeSet<String>,
    pub jobs: Vec<Job>,
}
impl Default for Journal {
    fn default() -> Self {
        Self {
            version: 1,
            revision: 1,
            config_revision: 1,
            config: Config::default(),
            baselines: BTreeMap::new(),
            seen: BTreeSet::new(),
            jobs: vec![],
        }
    }
}
pub struct File {
    path: PathBuf,
}
impl File {
    pub fn new(directory: &Path) -> Result<Self, String> {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(directory)
            .map_err(|_| "Orca 기록 폴더를 만들지 못했어요.")?;
        let meta =
            fs::symlink_metadata(directory).map_err(|_| "Orca 기록 폴더를 확인하지 못했어요.")?;
        if !meta.is_dir() || meta.uid() != unsafe { libc::getuid() } || meta.mode() & 0o077 != 0 {
            return Err("Orca 기록 폴더의 접근 권한을 확인해 주세요.".into());
        }
        Ok(Self {
            path: directory.join("orca-workflow.json"),
        })
    }
    pub fn read(&self) -> Result<Journal, String> {
        let meta = match fs::symlink_metadata(&self.path) {
            Ok(m) => m,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Journal::default()),
            Err(_) => return Err("Orca 기록을 확인하지 못했어요.".into()),
        };
        if !meta.is_file()
            || meta.uid() != unsafe { libc::getuid() }
            || meta.mode() & 0o077 != 0
            || meta.len() > 4 * 1024 * 1024
        {
            return Err("Orca 기록의 형식과 권한을 확인해 주세요.".into());
        }
        let mut journal: Journal = serde_json::from_slice(
            &fs::read(&self.path).map_err(|_| "Orca 기록을 읽지 못했어요.")?,
        )
        .map_err(|_| "Orca 기록이 손상되어 자동 실행을 중단했어요. 원본은 보존됩니다.")?;
        if journal.version != 1 || journal.jobs.len() > 200 || journal.seen.len() > 10_000 {
            return Err("지원하지 않는 Orca 기록이에요. 원본은 보존됩니다.".into());
        }
        journal.config = super::policy::validate_config(journal.config)?;
        for job in &mut journal.jobs {
            if job.status == "dispatching" {
                job.status = "uncertain".into();
                job.message =
                    "실행 결과를 받기 전에 앱이 종료됐어요. Orca에서 기존 작업을 확인해 주세요."
                        .into();
            }
        }
        Ok(journal)
    }
    pub fn write(&self, journal: &Journal) -> Result<(), String> {
        let temp = self
            .path
            .with_file_name(format!(".orca-{}.tmp", uuid::Uuid::new_v4()));
        let result = (|| {
            let mut file = OpenOptions::new()
                .write(true)
                .create_new(true)
                .mode(0o600)
                .open(&temp)
                .map_err(|_| "Orca 기록을 저장하지 못했어요.")?;
            serde_json::to_writer(&mut file, journal)
                .map_err(|_| "Orca 기록을 저장하지 못했어요.")?;
            file.flush()
                .and_then(|_| file.sync_all())
                .map_err(|_| "Orca 기록을 저장하지 못했어요.")?;
            fs::rename(&temp, &self.path).map_err(|_| "Orca 기록을 교체하지 못했어요.")?;
            std::fs::File::open(self.path.parent().unwrap())
                .and_then(|f| f.sync_all())
                .map_err(|_| "Orca 기록을 확정하지 못했어요.")?;
            Ok(())
        })();
        let _ = fs::remove_file(temp);
        result
    }
}
