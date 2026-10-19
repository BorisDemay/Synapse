use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Manager, State};
use tauri_plugin_dialog::DialogExt;

use crate::http::{InstanceClient, SynapseRequest, SynapseResponse};
use crate::local_folder::{FolderEntry, LocalFolderMirror, default_folder_path};

/// Native boundary for the shared web client.
///
/// The webview has no filesystem or arbitrary HTTP permission.  It can only
/// configure one validated Synapse instance and invoke the closed request enum
/// from `http.rs`. The session cookie stays in Rust; a remembered device may
/// persist that opaque token in the application data directory, never in Vue.
pub struct VaultCommands {
    http: Mutex<Option<Arc<InstanceClient>>>,
}

impl VaultCommands {
    pub fn new() -> Self {
        Self {
            http: Mutex::new(None),
        }
    }

    fn http_client(&self) -> Result<Arc<InstanceClient>, String> {
        self.http
            .lock()
            .map_err(|_| "instance client is unavailable".to_owned())?
            .clone()
            .ok_or_else(|| "instance url is not configured".to_owned())
    }

    pub fn instance_origin(&self) -> Result<String, String> {
        self.http_client().map(|client| client.origin())
    }

    pub fn set_instance_url(&self, url: String) -> Result<String, String> {
        self.set_instance_url_with_session_store(url, None)
    }

    pub fn set_instance_url_with_session_store(
        &self,
        url: String,
        store: Option<PathBuf>,
    ) -> Result<String, String> {
        let client = InstanceClient::connect_with_session_store(&url, store)?;
        let origin = client.origin();
        *self
            .http
            .lock()
            .map_err(|_| "instance client is unavailable".to_owned())? = Some(Arc::new(client));
        Ok(origin)
    }

    pub async fn synapse_request(
        &self,
        request: SynapseRequest,
    ) -> Result<SynapseResponse, String> {
        self.http_client()?.bridge_request(request).await
    }
}

impl Default for VaultCommands {
    fn default() -> Self {
        Self::new()
    }
}

#[tauri::command]
pub fn set_instance_url(
    url: String,
    commands: State<'_, VaultCommands>,
    app: AppHandle,
) -> Result<String, String> {
    let store = app
        .path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join("remembered-session"));
    commands.set_instance_url_with_session_store(url, store)
}

#[tauri::command]
pub async fn synapse_request(
    request: SynapseRequest,
    commands: State<'_, VaultCommands>,
) -> Result<SynapseResponse, String> {
    commands.synapse_request(request).await
}

#[derive(Default, Deserialize, Serialize)]
struct FolderConfigFile {
    roots: BTreeMap<String, String>,
}

#[derive(Default)]
pub struct LocalFolderRegistry {
    writes: tokio::sync::Mutex<()>,
}

impl LocalFolderRegistry {
    pub fn new() -> Self {
        Self::default()
    }
}

const LIFECYCLE_UNAVAILABLE: &str = "replica lifecycle is unavailable";

/// Opaque, process-local authority for the currently active desktop replica.
///
/// Its partition fingerprints must never be returned, persisted, formatted, or
/// serialized. Future filesystem checkpoints use this same mutex before an
/// irreversible effect.
pub struct LifecycleFence {
    active: Mutex<Option<LifecyclePartition>>,
}

#[allow(dead_code)]
struct LifecyclePartition {
    account: synapse_core::ContentHash,
    root: synapse_core::ContentHash,
    vault: synapse_core::ContentHash,
}

impl LifecycleFence {
    pub fn new() -> Self {
        Self {
            active: Mutex::new(None),
        }
    }

    fn activate(&self, user_id: &str, vault_id: &str, root: &Path) -> Result<(), &'static str> {
        if synapse_core::VaultId::parse(user_id).is_err()
            || synapse_core::VaultId::parse(vault_id).is_err()
        {
            return Err(LIFECYCLE_UNAVAILABLE);
        }
        let partition = LifecyclePartition {
            account: synapse_core::ContentHash::from_bytes(user_id.as_bytes()),
            root: synapse_core::ContentHash::from_bytes(root.as_os_str().as_encoded_bytes()),
            vault: synapse_core::ContentHash::from_bytes(vault_id.as_bytes()),
        };
        *self.active.lock().map_err(|_| LIFECYCLE_UNAVAILABLE)? = Some(partition);
        Ok(())
    }

    #[allow(dead_code)]
    fn checkpoint(&self) -> Result<(), &'static str> {
        self.active
            .lock()
            .map_err(|_| LIFECYCLE_UNAVAILABLE)?
            .as_ref()
            .map(|_| ())
            .ok_or(LIFECYCLE_UNAVAILABLE)
    }

    #[allow(dead_code)]
    fn checkpoint_for(
        &self,
        user_id: &str,
        vault_id: &str,
        root: &Path,
    ) -> Result<(), &'static str> {
        if synapse_core::VaultId::parse(user_id).is_err()
            || synapse_core::VaultId::parse(vault_id).is_err()
        {
            return Err(LIFECYCLE_UNAVAILABLE);
        }
        let account = synapse_core::ContentHash::from_bytes(user_id.as_bytes());
        let root = synapse_core::ContentHash::from_bytes(root.as_os_str().as_encoded_bytes());
        let vault = synapse_core::ContentHash::from_bytes(vault_id.as_bytes());
        let active = self.active.lock().map_err(|_| LIFECYCLE_UNAVAILABLE)?;
        match active.as_ref() {
            Some(partition)
                if partition.account == account
                    && partition.root == root
                    && partition.vault == vault =>
            {
                Ok(())
            }
            _ => Err(LIFECYCLE_UNAVAILABLE),
        }
    }

    fn invalidate(&self) -> Result<(), &'static str> {
        *self.active.lock().map_err(|_| LIFECYCLE_UNAVAILABLE)? = None;
        Ok(())
    }
}

impl Default for LifecycleFence {
    fn default() -> Self {
        Self::new()
    }
}

fn config_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_config_dir()
        .map_err(|_| "local folder is unavailable")?;
    Ok(dir.join("local-folders.json"))
}

fn load_config(app: &AppHandle) -> FolderConfigFile {
    let path = match config_path(app) {
        Ok(path) => path,
        Err(_) => return FolderConfigFile::default(),
    };
    std::fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn save_config(app: &AppHandle, config: &FolderConfigFile) -> Result<(), String> {
    let path = config_path(app)?;
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent).map_err(|_| "local folder is unavailable")?;
    }
    let bytes = serde_json::to_vec(config).map_err(|_| "local folder is unavailable")?;
    use std::io::Write;
    let temporary = path.with_extension(format!("{}.pending", synapse_core::VaultId::new()));
    let mut file = std::fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temporary)
        .map_err(|_| "local folder is unavailable")?;
    file.write_all(&bytes)
        .and_then(|()| file.sync_all())
        .map_err(|_| "local folder is unavailable")?;
    drop(file);
    std::fs::rename(&temporary, &path).map_err(|_| "local folder is unavailable")?;
    #[cfg(unix)]
    if let Some(parent) = path.parent() {
        std::fs::File::open(parent)
            .and_then(|directory| directory.sync_all())
            .map_err(|_| "local folder is unavailable")?;
    }
    Ok(())
}

fn default_root(app: &AppHandle, vault_id: &str) -> Result<PathBuf, String> {
    let base = app
        .path()
        .document_dir()
        .or_else(|_| app.path().app_data_dir())
        .map_err(|_| "local folder is unavailable")?;
    default_folder_path(&base, vault_id)
}

fn persist_root(app: &AppHandle, vault_id: &str, root: &std::path::Path) -> Result<(), String> {
    let mut config = load_config(app);
    config
        .roots
        .insert(vault_id.to_owned(), root.to_string_lossy().into_owned());
    save_config(app, &config)
}

fn resolve_root(app: &AppHandle, vault_id: &str) -> Result<PathBuf, String> {
    if let Some(stored) = load_config(app).roots.get(vault_id) {
        return Ok(PathBuf::from(stored));
    }
    default_root(app, vault_id)
}

async fn validated_linked_root(app: &AppHandle, vault_id: &str) -> Result<PathBuf, String> {
    synapse_core::VaultId::parse(vault_id).map_err(|_| LIFECYCLE_UNAVAILABLE)?;
    let root = resolve_root(app, vault_id).map_err(|_| LIFECYCLE_UNAVAILABLE)?;
    let metadata = tokio::fs::symlink_metadata(&root)
        .await
        .map_err(|_| LIFECYCLE_UNAVAILABLE)?;
    if !metadata.is_dir() || metadata.file_type().is_symlink() {
        return Err(LIFECYCLE_UNAVAILABLE.to_owned());
    }
    LocalFolderMirror::open_for_vault(root, vault_id)
        .await
        .map(|mirror| mirror.root())
        .map_err(|_| LIFECYCLE_UNAVAILABLE.to_owned())
}

#[tauri::command]
pub async fn activate_replica_lifecycle_fence(
    user_id: String,
    vault_id: String,
    app: AppHandle,
    fence: State<'_, LifecycleFence>,
) -> Result<(), String> {
    let root = validated_linked_root(&app, &vault_id).await?;
    fence
        .activate(&user_id, &vault_id, &root)
        .map_err(str::to_owned)
}

#[tauri::command]
pub fn invalidate_replica_lifecycle_fence(fence: State<'_, LifecycleFence>) -> Result<(), String> {
    fence.invalidate().map_err(str::to_owned)
}

#[tauri::command]
pub async fn ensure_local_vault_folder(
    vault_id: String,
    app: AppHandle,
    registry: State<'_, LocalFolderRegistry>,
) -> Result<String, String> {
    let _guard = registry.writes.lock().await;
    let root = resolve_root(&app, &vault_id)?;
    let mirror = LocalFolderMirror::open_for_vault(root, &vault_id).await?;
    mirror.claim_selection().await?;
    persist_root(&app, &vault_id, &mirror.root())?;
    Ok(mirror.root().to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn mirror_local_vault_folder(
    vault_id: String,
    entries: Vec<FolderEntry>,
    app: AppHandle,
    registry: State<'_, LocalFolderRegistry>,
) -> Result<String, String> {
    let _guard = registry.writes.lock().await;
    let root = resolve_root(&app, &vault_id)?;
    let mut mirror = LocalFolderMirror::open_for_vault(root, &vault_id).await?;
    mirror.replace_snapshot(&entries).await?;
    persist_root(&app, &vault_id, &mirror.root())?;
    Ok(mirror.root().to_string_lossy().into_owned())
}

#[tauri::command]
pub async fn choose_local_vault_folder(
    vault_id: Option<String>,
    app: AppHandle,
    registry: State<'_, LocalFolderRegistry>,
) -> Result<Option<String>, String> {
    if let Some(id) = &vault_id {
        synapse_core::VaultId::parse(id).map_err(|_| "invalid vault path")?;
    }
    let (sender, receiver) = tokio::sync::oneshot::channel();
    app.dialog()
        .file()
        .set_title("Choisir un dossier de coffre Synapse")
        .pick_folder(move |path| {
            let _ = sender.send(path);
        });
    let Some(path) = receiver.await.map_err(|_| "folder selection failed")? else {
        return Ok(None);
    };
    let path = path.into_path().map_err(|_| "invalid vault path")?;
    let path = path.to_str().ok_or("invalid vault path")?.to_owned();
    if let Some(vault_id) = vault_id {
        return bind_local_vault_folder(vault_id, path, app, registry)
            .await
            .map(Some);
    }
    Ok(Some(path))
}

#[tauri::command]
pub async fn bind_local_vault_folder(
    vault_id: String,
    path: String,
    app: AppHandle,
    registry: State<'_, LocalFolderRegistry>,
) -> Result<String, String> {
    let _guard = registry.writes.lock().await;
    synapse_core::VaultId::parse(&vault_id).map_err(|_| "invalid vault path")?;
    let root = PathBuf::from(path);
    let mirror = LocalFolderMirror::open_for_vault(root, &vault_id).await?;
    mirror.claim_selection().await?;
    persist_root(&app, &vault_id, &mirror.root())?;
    Ok(mirror.root().to_string_lossy().into_owned())
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::LifecycleFence;

    #[test]
    fn lifecycle_fence_refuses_a_missing_partition_generically() {
        let fence = LifecycleFence::new();

        assert_eq!(fence.checkpoint(), Err("replica lifecycle is unavailable"));
    }

    #[test]
    fn lifecycle_fence_drops_attestation_after_invalidation() {
        let fence = LifecycleFence::new();
        let root = Path::new("/synthetic/linked-replica");
        let vault_id = "0198e5de-1111-7222-8333-444455556666";

        fence
            .activate("0198e5de-1111-7222-8333-444455556665", vault_id, root)
            .expect("valid partition activates");
        assert_eq!(
            fence.checkpoint_for("0198e5de-1111-7222-8333-444455556665", vault_id, root),
            Ok(())
        );
        fence.invalidate().expect("invalidation succeeds");

        assert_eq!(
            fence.checkpoint_for("0198e5de-1111-7222-8333-444455556665", vault_id, root),
            Err("replica lifecycle is unavailable")
        );
    }

    #[test]
    fn lifecycle_fence_replaces_a_previous_partition_without_leaking_inputs() {
        let fence = LifecycleFence::new();
        let first_root = Path::new("/synthetic/first-replica");
        let second_root = Path::new("/synthetic/second-replica");
        let first_vault = "0198e5de-1111-7222-8333-444455556666";
        let second_vault = "0198e5de-1111-7222-8333-444455556667";

        fence
            .activate(
                "0198e5de-1111-7222-8333-444455556664",
                first_vault,
                first_root,
            )
            .expect("first partition activates");
        fence
            .activate(
                "0198e5de-1111-7222-8333-444455556663",
                second_vault,
                second_root,
            )
            .expect("second partition replaces the first");

        assert_eq!(
            fence.checkpoint_for(
                "0198e5de-1111-7222-8333-444455556664",
                first_vault,
                first_root
            ),
            Err("replica lifecycle is unavailable")
        );
        assert_eq!(
            fence.checkpoint_for(
                "0198e5de-1111-7222-8333-444455556663",
                second_vault,
                second_root
            ),
            Ok(())
        );
    }

    #[test]
    fn lifecycle_fence_rejects_invalid_vaults_with_a_generic_diagnostic() {
        let fence = LifecycleFence::new();
        let fixture_user = "fixture-user-token";
        let fixture_root = Path::new("/synthetic/fixture-note-id-binding-id.md");
        let error = fence
            .activate(fixture_user, "not-a-vault-id", fixture_root)
            .expect_err("invalid vault ids fail closed");

        assert_eq!(error, "replica lifecycle is unavailable");
        for forbidden in [fixture_user, "/synthetic", "note-id", "binding-id", "token"] {
            assert!(!error.contains(forbidden));
        }
    }
}
