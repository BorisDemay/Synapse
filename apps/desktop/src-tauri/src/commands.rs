use std::collections::BTreeMap;
use std::path::PathBuf;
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
    active: Mutex<Option<()>>,
}

impl LifecycleFence {
    pub fn new() -> Self {
        Self {
            active: Mutex::new(None),
        }
    }

    fn activate(&self, vault_id: &str) -> Result<(), &'static str> {
        if synapse_core::VaultId::parse(vault_id).is_err() {
            return Err(LIFECYCLE_UNAVAILABLE);
        }
        Err(LIFECYCLE_UNAVAILABLE)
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

#[tauri::command]
pub fn activate_replica_lifecycle_fence(
    vault_id: String,
    fence: State<'_, LifecycleFence>,
) -> Result<(), String> {
    fence.activate(&vault_id).map_err(str::to_owned)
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
    fence: State<'_, LifecycleFence>,
) -> Result<String, String> {
    fence.checkpoint().map_err(str::to_owned)?;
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
    fence: State<'_, LifecycleFence>,
) -> Result<String, String> {
    fence.checkpoint().map_err(str::to_owned)?;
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
    fence: State<'_, LifecycleFence>,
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
        return bind_local_vault_folder(vault_id, path, app, registry, fence)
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
    fence: State<'_, LifecycleFence>,
) -> Result<String, String> {
    fence.checkpoint().map_err(str::to_owned)?;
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
    use super::{LIFECYCLE_UNAVAILABLE, LifecycleFence};

    const COMMANDS_SOURCE: &str = include_str!("commands.rs");

    #[test]
    fn lifecycle_fence_refuses_a_missing_partition_generically() {
        let fence = LifecycleFence::new();

        assert_eq!(fence.checkpoint(), Err("replica lifecycle is unavailable"));
    }

    #[test]
    fn replica_activation_intent_exposes_no_webview_account_or_root() {
        let activation = COMMANDS_SOURCE
            .split("pub fn activate_replica_lifecycle_fence(")
            .nth(1)
            .and_then(|source| source.split("#[tauri::command]").next())
            .expect("activation command exists");

        assert!(activation.contains("vault_id: String"));
        for forbidden in [
            "user_id",
            "account",
            "profile",
            "app: AppHandle",
            "validated_linked_root",
            "path",
            "token",
            "note_id",
            "binding_id",
            "hash",
            "generation",
            "permit",
            "handle",
        ] {
            assert!(
                !activation.contains(forbidden),
                "activation bridge must not expose {forbidden}"
            );
        }
    }

    #[test]
    fn lifecycle_fence_refuses_forgeable_activation_without_native_authority() {
        let fence = LifecycleFence::new();
        let vault_id = "0198e5de-1111-7222-8333-444455556666";

        assert_eq!(fence.activate(vault_id), Err(LIFECYCLE_UNAVAILABLE));
        assert_eq!(fence.checkpoint(), Err(LIFECYCLE_UNAVAILABLE));
    }

    #[test]
    fn lifecycle_refusal_is_generic_and_redacts_forgeable_partition_sentinels() {
        let fence = LifecycleFence::new();
        let fixture_vault = "0198e5de-1111-7222-8333-444455556666";

        let error = fence
            .activate(fixture_vault)
            .expect_err("native authority is unavailable");

        assert_eq!(error, LIFECYCLE_UNAVAILABLE);
        for forbidden in [
            fixture_vault,
            "fixture-account-profile",
            "/synthetic",
            "fixture-token",
            "fixture-note-id",
            "fixture-binding-id",
            "fixture-hash",
            "fixture-generation",
            "fixture-permit",
            "fixture-handle",
        ] {
            assert!(!error.contains(forbidden));
        }
    }

    #[test]
    fn replica_commands_checkpoint_before_their_first_effectful_seam() {
        for (command, first_effect) in [
            ("ensure_local_vault_folder", "resolve_root(&app, &vault_id)"),
            ("mirror_local_vault_folder", "resolve_root(&app, &vault_id)"),
            ("bind_local_vault_folder", "PathBuf::from(path)"),
        ] {
            let body = COMMANDS_SOURCE
                .split(&format!("pub async fn {command}("))
                .nth(1)
                .and_then(|source| source.split("#[tauri::command]").next())
                .expect("replica command exists");
            let checkpoint = body
                .find("fence.checkpoint()")
                .expect("replica command checks native lifecycle authority");
            let effect = body.find(first_effect).expect("first effect seam exists");

            assert!(
                checkpoint < effect,
                "{command} must check native authority before {first_effect}"
            );
        }
    }
}
