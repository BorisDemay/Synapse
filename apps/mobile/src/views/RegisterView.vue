<script setup lang="ts">
import { onUnmounted, ref } from "vue";
import { RouterLink, useRoute } from "vue-router";

import Button from "primevue/button";
import InputText from "primevue/inputtext";
import Message from "primevue/message";
import Password from "primevue/password";

import { onSecretInputsReset } from "../../../web/src/platform/secret-inputs";
import { useAuthStore } from "../../../web/src/stores/auth";
import { boundInstanceUrl, connectInstance } from "../platform/instance";
import { instanceErrorMessage } from "./instance-errors";

const auth = useAuthStore();
const route = useRoute();
const bound = boundInstanceUrl();
const instanceUrl = ref(
  bound ?? (import.meta.env.DEV ? "http://127.0.0.1:3000" : ""),
);
const email = ref("");
const password = ref("");
// Nothing typed before a long absence stays in the form (ADR 0027).
const stopSecretReset = onSecretInputsReset(() => {
  password.value = "";
  invitationToken.value = "";
});
onUnmounted(stopSecretReset);
const invitationToken = ref(
  typeof route.query.invitation === "string" ? route.query.invitation : "",
);
const error = ref("");
const busy = ref(false);
const registered = ref(false);

async function submit() {
  if (busy.value) return;
  error.value = "";
  busy.value = true;
  try {
    try {
      // The first instance binds this phone; another one is changed from the
      // login screen, which asks for confirmation.
      await connectInstance(instanceUrl.value);
    } catch (cause) {
      error.value = instanceErrorMessage(cause);
      return;
    }
    await auth.register({
      email: email.value,
      invitationToken: invitationToken.value.trim() || undefined,
      password: password.value,
    });
    password.value = "";
    invitationToken.value = "";
    registered.value = true;
  } catch {
    password.value = "";
    error.value =
      "Inscription impossible. Si l’instance n’accepte que les invitations, saisissez votre code. Sinon, vérifiez votre connexion et les informations saisies.";
  } finally {
    busy.value = false;
  }
}
</script>

<template>
  <main class="auth-page">
    <section class="auth-content">
      <div class="auth-card">
        <h2>Créer un compte</h2>
        <p v-if="registered" class="subtitle" role="status">
          Compte créé. Ouvrez le lien d’activation envoyé par email, puis
          connectez-vous.
        </p>
        <form v-else class="form-stack" @submit.prevent="submit">
          <p v-if="bound !== null" class="form-hint">
            Instance : <strong>{{ bound }}</strong
            >. Pour en changer, passez par l’écran de connexion.
          </p>
          <div v-else class="form-field">
            <label for="register-instance">Adresse de l’instance</label>
            <InputText
              id="register-instance"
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
            <label for="register-email">Email</label>
            <InputText
              id="register-email"
              v-model="email"
              autocomplete="username"
              fluid
              inputmode="email"
              required
              type="text"
            />
          </div>
          <div class="form-field">
            <label for="register-password">Mot de passe</label>
            <Password
              v-model="password"
              autocomplete="new-password"
              fluid
              input-id="register-password"
              required
              toggle-mask
            />
          </div>
          <div class="form-field">
            <label for="register-invitation"
              >Code d’invitation (si l’instance l’exige)</label
            >
            <InputText
              id="register-invitation"
              v-model="invitationToken"
              autocomplete="off"
              fluid
            />
          </div>
          <div v-if="error" role="alert">
            <Message :closable="false" severity="error">{{ error }}</Message>
          </div>
          <Button
            :disabled="busy"
            :loading="busy"
            label="Créer le compte"
            type="submit"
          />
        </form>
        <p class="form-footer">
          <RouterLink to="/login">Retour à la connexion</RouterLink>
        </p>
      </div>
    </section>
  </main>
</template>
