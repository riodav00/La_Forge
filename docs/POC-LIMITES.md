# Simplifications volontaires du POC (à traiter pour une industrialisation)

## Plateforme
- **Authentification locale** (scrypt, cookie de session), comptes de démonstration créés au premier lancement, pas de
  SSO, pas de politique de mot de passe ni de verrouillage après échecs, pas de protection CSRF dédiée
  (cookie `SameSite=Strict` seulement).
- **SQLite** mono-instance, tâches de génération exécutées en mémoire dans le processus (pas de file d'attente) :
  un redémarrage pendant une génération laisse la demande « en cours ».
- **Secret HMAC** des liens d'outils dans `.env` (valeur par défaut à changer) ; pas de rotation.
- Origine séparée = autre hôte/port sur la même machine. En production : sous-domaine dédié, TLS, en-têtes HSTS.
- Pas de limitation de débit, de quotas par utilisateur, ni de supervision.
- Fichiers d'exemple stockés en clair dans `data/tmp`, supprimés à la publication, à l'abandon ou après 24 h.

## Contrôles
- L'analyse statique est **conservatrice** (faux positifs assumés, ex. `.constructor`, `Image`, copie de `window`).
  Elle ne fait pas d'analyse de flux : la défense repose sur la combinaison AST + CSP à empreintes + iframe sandbox
  + test headless.
- Détection des secrets et données personnelles par motifs (regex) sur le texte produit par le LLM.
- Test d'exécution : chargement + appel de `window.__forge.run` uniquement. Pas d'exploration de l'interface (clics),
  et la vérification de cohérence ne porte que sur la première feuille et sur une sortie tabulaire unique.
- Le rescan rejoue par défaut les contrôles statiques, de bibliothèques et de CSP. Le test d'exécution est optionnel,
  et les fichiers d'exemple ne sont plus disponibles au moment du rescan.
- Un outil archivé puis mis en quarantaine revient « publié » (et non « archivé ») lorsqu'il est rétabli.
- Pas de signature cryptographique des artefacts (seulement l'empreinte sha256 tracée).

## LLM
- Une seule passe de clarification (3 questions maximum), sans dialogue libre.
- Le fournisseur simulé (`mock`) ne couvre que les scénarios de démonstration et de test.
- Pas de suivi des coûts ni des Tokens consommés (seuls les volumes et les erreurs sont journalisés).

## Interface
- Pas d'internationalisation (français uniquement), accessibilité de base non auditée.
- Le mode avancé est une simple préférence d'affichage ; l'accès au code reste réservé au propriétaire ou à
  l'administrateur côté serveur.

## Fichiers d'exemple
- Extraction locale « au mieux » : le texte des PDF scannés ou à polices non standard n'est pas extrait (le modèle
  le lit directement s'il accepte les PDF) ; les anciens formats .doc et .ppt ne sont pas acceptés.
- Un outil généré ne peut pas lire de PDF ni d'image (aucune bibliothèque autorisée) : ces fichiers servent de modèle
  ou de cahier des charges à l'IA.
- Pas d'exécution de code côté modèle (« code interpreter ») : l'API chat/completions ne le propose pas ; le modèle lit
  directement le contenu transmis.
