import {
  InstanceChangeRequiredError,
  PendingOperationsError,
} from "../platform/instance";

/** User-facing text for an instance the app could not connect to. */
export function instanceErrorMessage(cause: unknown): string {
  if (cause instanceof PendingOperationsError) {
    return "Des modifications attendent encore d’être envoyées à l’instance actuelle. Reconnectez-vous à elle et laissez la synchronisation se terminer avant d’en changer.";
  }
  if (cause instanceof InstanceChangeRequiredError) {
    return "Cet appareil est lié à une autre instance. Changez d’instance pour continuer.";
  }
  if (cause === "instance url must be https") {
    return "L’adresse de l’instance doit commencer par https://.";
  }
  if (cause === "instance url must be the root of its origin") {
    return "Indiquez l’adresse de l’instance sans chemin, par exemple https://notes.exemple.fr";
  }
  if (cause === "invalid instance url") {
    return "Adresse d’instance invalide. Exemple : https://notes.exemple.fr";
  }
  return "Serveur injoignable. Vérifiez votre connexion ou l’adresse de l’instance, puis réessayez.";
}
