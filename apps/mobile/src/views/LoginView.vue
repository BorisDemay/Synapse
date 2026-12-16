<script setup lang="ts">
import { computed, onMounted, onUnmounted, ref } from "vue";
import { RouterLink, useRouter } from "vue-router";

import Button from "primevue/button";
import InputText from "primevue/inputtext";
import Message from "primevue/message";
import Password from "primevue/password";

import { onSecretInputsReset } from "../../../web/src/platform/secret-inputs";
import { AuthError, useAuthStore } from "../../../web/src/stores/auth";
import {
  InstanceChangeRequiredError,
  boundInstanceUrl,
  connectInstance,
  switchInstance,
} from "../platform/instance";
import { instanceErrorMessage } from "./instance-errors";

const auth = useAuthStore();
const router = useRouter();
const bound = ref(boundInstanceUrl());
const instanceUrl = ref(
  bound.value ?? (import.meta.env.DEV ? "http://127.0.0.1:3000" : ""),
);
const editingInstance = ref(bound.value === null);
/** Set when the entered instance differs from the one this device uses. */
const confirmingSwitch = ref(false);
const email = ref("");
const password = ref("");
// Nothing typed before a long absence stays in the form (ADR 0027).
const stopSecretReset = onSecretInputsReset(() => {
  password.value = "";
});
onUnmounted(stopSecretReset);
const rememberDevice = ref(false);
const busy = ref(false);
const error = ref("");

const instanceLabel = computed(() =>
  instanceUrl.value
    .trim()
    .replace(/^https?:\/\//, "")
    .replace(/\/$/, ""),
);

onMounted(async () => {
  if (bound.value === null) return;
  // Offline: the form still shows; signing in reports the error.
  await connectInstance(bound.value).catch(() => undefined);
});

async function signIn() {
  await auth.login(email.value, password.value, {
    rememberDevice: rememberDevice.value,
  });
  password.value = "";
  // The trusted device only unlocks after a gesture on the unlock screen.
  await router.push("/unlock");
}

async function submit() {
  if (busy.value) return;
  error.value = "";
  busy.value = true;
  try {
    try {
      await connectInstance(instanceUrl.value);
    } catch (cause) {
      if (cause instanceof InstanceChangeRequiredError) {
        confirmingSwitch.value = true;
        return;
      }
      editingInstance.value = true;
      error.value = instanceErrorMessage(cause);
      return;
    }
    bound.value = boundInstanceUrl();
    await signIn();
  } catch (cause) {
    password.value = "";
    error.value = signInErrorMessage(cause);
  } finally {
    busy.value = false;
  }
}

async function confirmSwitch() {
  if (busy.value) return;
  error.value = "";
  busy.value = true;
  try {
    await switchInstance(instanceUrl.value);
    bound.value = boundInstanceUrl();
    confirmingSwitch.value = false;
    await signIn();
  } catch (cause) {
    password.value = "";
    error.value =
      cause instanceof AuthError
        ? signInErrorMessage(cause)
        : instanceErrorMessage(cause);
  } finally {
    busy.value = false;
  }
}

function cancelSwitch() {
  confirmingSwitch.value = false;
  instanceUrl.value = bound.value ?? "";
}

function signInErrorMessage(cause: unknown): string {
  if (cause instanceof AuthError) {
    if (cause.status === 403) {
      return "Compte non activé. Ouvrez le lien d’activation envoyé par email (vérifiez vos spams), puis réessayez.";
    }
    if (cause.status === 401) return "Email ou mot de passe incorrect.";
    return "Connexion impossible.";
  }
  return instanceErrorMessage(cause);
}
</script>

<template>
  <main class="auth-page">
    <section class="auth-content">
      <div class="auth-card">
        <div class="page-toolbar">
          <span class="brand-mark"
            ><span class="brand-symbol" aria-hidden="true">S</span
            >Connexion</span
          >
        </div>
        <h2>Bon retour.</h2>
        <p class="subtitle">
          Connectez-vous à votre instance. Vos notes restent chiffrées sur ce
          téléphone, et la phrase de déchiffrement ne le quitte jamais.
        </p>
        <div v-if="confirmingSwitch" class="instance-switch" role="alertdialog">
          <p>
            Ce téléphone est lié à <strong>{{ bound }}</strong
            >. Passer à <strong>{{ instanceLabel }}</strong> efface les notes
            chiffrées gardées ici pour l’instance actuelle. Rien n’est supprimé
            sur le serveur.
          </p>
          <Button
            :disabled="busy"
            :loading="busy"
            label="Changer d’instance"
            severity="danger"
            @click="confirmSwitch"
          />
          <Button
            :disabled="busy"
            label="Annuler"
            outlined
            severity="secondary"
            @click="cancelSwitch"
          />
          <div v-if="error" role="alert">
            <Message :closable="false" severity="error">{{ error }}</Message>
          </div>
        </div>
        <form v-else class="form-stack" @submit.prevent="submit">
          <div v-if="!editingInstance" class="instance-summary">
            <span class="instance-summary-label">Instance</span>
            <span class="instance-summary-url">{{ instanceLabel }}</span>
            <button type="button" @click="editingInstance = true">
              Changer
            </button>
          </div>
          <div v-else class="form-field">
            <label for="login-instance">Adresse de l’instance</label>
            <InputText
              id="login-instance"
              v-model="instanceUrl"
              autocomplete="url"
              fluid
              inputmode="url"
              placeholder="https://notes.exemple.fr"
              required
              type="url"
            />
          </div>
          <div class="form-field">
            <label for="login-email">Email</label>
            <InputText
              id="login-email"
              v-model="email"
              autocomplete="username"
              fluid
              inputmode="email"
              required
              type="text"
            />
          </div>
          <div class="form-field">
            <label for="login-password">Mot de passe</label>
            <Password
              v-model="password"
              autocomplete="current-password"
              :feedback="false"
              fluid
              input-id="login-password"
              required
              toggle-mask
            />
          </div>
          <label class="trusted-device-option" for="login-remember-device">
            <input
              id="login-remember-device"
              v-model="rememberDevice"
              type="checkbox"
            />
            <span
              >Se souvenir de ce téléphone (session de 30 jours). À éviter sur
              un appareil partagé.</span
            >
          </label>
          <div v-if="error" role="alert">
            <Message :closable="false" severity="error">{{ error }}</Message>
          </div>
          <Button
            :disabled="busy"
            :loading="busy"
            label="Se connecter"
            type="submit"
          />
        </form>
        <p v-if="!confirmingSwitch" class="form-footer">
          Pas encore de compte ?
          <RouterLink to="/register">Créer un compte</RouterLink>
        </p>
      </div>
    </section>
  </main>
</template>

<style scoped>
.instance-summary {
  display: flex;
  align-items: baseline;
  gap: 0.5rem;
  font-size: 0.9rem;
}

.instance-summary-label {
  color: var(--synapse-color-text-muted);
}

.instance-summary-url {
  flex: 1;
  min-width: 0;
  overflow: hidden;
  font-weight: 650;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.instance-summary button {
  padding: 0.25rem 0;
  border: 0;
  color: var(--synapse-color-accent);
  background: none;
  font: inherit;
  font-weight: 650;
}

.instance-switch {
  display: grid;
  gap: 0.75rem;
}
</style>
