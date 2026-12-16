import {
  createMemoryHistory,
  createRouter,
  createWebHistory,
  type Router,
} from "vue-router";

import LoginView from "./views/LoginView.vue";
import RegisterView from "./views/RegisterView.vue";
import UnlockVaultView from "../../web/src/views/UnlockVaultView.vue";
import VaultView from "../../web/src/views/VaultView.vue";

export interface AuthenticationState {
  isAuthenticated: boolean;
}

export interface VaultAccessState {
  isUnlocked: boolean;
}

/** The mobile client has no admin console, local mode or activation page. */
export function createAppRouter(
  auth: AuthenticationState,
  vault: VaultAccessState,
  options: { memory?: boolean } = {},
): Router {
  const router = createRouter({
    history: options.memory ? createMemoryHistory() : createWebHistory(),
    routes: [
      { component: LoginView, path: "/login" },
      { component: RegisterView, path: "/register" },
      { component: UnlockVaultView, path: "/unlock" },
      { component: VaultView, path: "/vault" },
      { path: "/:pathMatch(.*)*", redirect: "/vault" },
    ],
  });
  router.beforeEach((to) => {
    // Matched records, not the raw path: /LOGIN/ resolves to /login too.
    const matched = to.matched.map((record) => record.path);
    if (matched.includes("/login") || matched.includes("/register")) {
      if (auth.isAuthenticated) return vault.isUnlocked ? "/vault" : "/unlock";
      return true;
    }
    if (!auth.isAuthenticated) return "/login";
    if (!matched.includes("/unlock") && !vault.isUnlocked) return "/unlock";
    return true;
  });
  return router;
}
