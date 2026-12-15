use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};

use crate::http::{InstanceClient, SynapseRequest, SynapseResponse, TransportPolicy};

/// File name, inside the application data directory, of the remembered
/// session. [`InstanceClient`] derives one origin-bound file from it.
const REMEMBERED_SESSION_FILE: &str = "remembered-session";

/// Path of the remembered session store for an application data directory.
pub fn remembered_session_path(app_data_dir: &Path) -> PathBuf {
    app_data_dir.join(REMEMBERED_SESSION_FILE)
}

/// Holds the single configured instance client of a native shell.
pub struct InstanceBridge {
    http: Mutex<Option<Arc<InstanceClient>>>,
    policy: TransportPolicy,
}

impl InstanceBridge {
    /// Desktop bridge: HTTPS, or HTTP on localhost.
    pub fn new() -> Self {
        Self::with_policy(TransportPolicy::Desktop)
    }

    pub fn with_policy(policy: TransportPolicy) -> Self {
        Self {
            http: Mutex::new(None),
            policy,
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
        let client = InstanceClient::connect_with_policy(&url, store, self.policy)?;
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

impl Default for InstanceBridge {
    fn default() -> Self {
        Self::new()
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use super::remembered_session_path;

    #[test]
    fn remembered_session_lives_in_the_application_data_directory() {
        assert_eq!(
            remembered_session_path(Path::new("/data/app")),
            Path::new("/data/app/remembered-session")
        );
    }
}
