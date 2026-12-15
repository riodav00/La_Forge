/** Erreur d'un appel de connecteur : statut HTTP renvoyé au client et code lisible par l'hôte (ex. consent_required). */
export class ConnectorError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string,
  ) {
    super(message);
  }
}
