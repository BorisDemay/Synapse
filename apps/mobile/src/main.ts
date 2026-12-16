import { createPinia } from "pinia";
import { createApp } from "vue";

import { initializeTheme, installSynapseUi } from "@synapse/ui";

import App from "./App.vue";
import { installDesktopFetchBridge } from "../../desktop/src/platform/fetch-bridge";
import { reconcileInstanceBinding } from "./platform/instance";
import { installLifecycle } from "./platform/lifecycle";
import { createAppRouter } from "./router";
import { installClientCapabilities } from "../../web/src/platform/capabilities";
import { useAuthStore } from "../../web/src/stores/auth";
import { useVaultStore } from "../../web/src/stores/vault";
import { startSyncCoordinator } from "../../web/src/sync/coordinator";
import "./styles.css";
import "../../web/src/styles.css";

/**
 * Android client (ADR 0027): the canonical web client behind the closed
 * native bridge, without plaintext transfer, assistant or administration.
 */
async function bootstrap() {
  installClientCapabilities({
    administration: false,
    assistant: false,
    automaticTrustedUnlock: false,
    plaintextTransfer: false,
  });
  // The bound instance comes from the profile only; development builds just
  // prefill the login form with the local API.
  installDesktopFetchBridge({ defaultInstanceUrl: null, failClosed: true });

  const app = createApp(App);
  const pinia = createPinia();
  app.use(pinia);
  installSynapseUi(app);
  initializeTheme();
  document.documentElement.lang = "fr";

  const auth = useAuthStore(pinia);
  const vault = useVaultStore(pinia);
  // Before any request: the bridge must reach the profile's own instance. If
  // the binding cannot be checked, no session is restored from a possibly
  // stale instance: the login screen connects explicitly.
  const bindingChecked = await reconcileInstanceBinding().then(
    () => true,
    () => false,
  );
  if (bindingChecked) await auth.restoreSession().catch(() => false);
  if (auth.isAuthenticated) {
    void auth.refreshStorageHealth();
    try {
      // Never unlocks here: the trusted device waits for a gesture.
      if ((await vault.listVaultIds()).length > 0) {
        vault.setHasEncryptedVault(true);
      }
    } catch {
      // The route guard keeps the user on the unlock path.
    }
  }

  const router = createAppRouter(auth, vault);
  // Before the sync coordinator: on return, the lock decision runs first.
  installLifecycle({
    showUnlock: () => router.replace("/unlock"),
    vault,
  });
  app.use(router);
  app.mount("#app");
  startSyncCoordinator(auth, vault, { websocket: false });
}

void bootstrap();
