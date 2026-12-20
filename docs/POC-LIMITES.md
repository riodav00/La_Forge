# Simplifications volontaires du POC (à traiter pour une industrialisation)

## Plateforme
- **Authentification locale** (scrypt, cookie de session), comptes de démonstration créés au premier lancement, pas de
  SSO, pas de politique de mot de passe (4 caractères au minimum) ni de verrouillage après échecs (ils sont seulement
  journalisés), pas de protection CSRF dédiée (cookie `HttpOnly` et `SameSite=Strict`, sans attribut `Secure`).
  Changer un mot de passe ne ferme pas les sessions déjà ouvertes ; désactiver le compte les ferme.
- **SQLite** mono-instance, tâches de génération exécutées en mémoire dans le processus (pas de file d'attente) :
  un redémarrage interrompt le traitement. Au démarrage suivant, la demande passe à « arrêtée » et se relance d'un clic,
  mais le travail en cours est perdu. Une exécution de workflow est de même notée comme interrompue.
- **Secret maître `FORGE_SECRET`** dans `.env` (valeur par défaut à changer) : il signe les liens d'outils et sert à dériver
  les clés de chiffrement (clés LiteLLM, secrets des connecteurs, jetons OAuth, espaces de stockage). Pas de rotation : le
  changer rend ces données illisibles. Azure Key Vault est prévu, pas encore disponible.
- Origine séparée = autre hôte/port sur la même machine. En production : sous-domaine dédié, TLS, en-têtes HSTS.
- Pas de limitation de débit générale sur l'API, ni de supervision. Des quotas existent seulement pour les connecteurs
  (par utilisateur et par service), les workflows (durée, appels, exécutions simultanées) et les espaces de stockage.
- Fichiers d'exemple stockés en clair dans `data/tmp`, supprimés à la publication ou à l'abandon. Ceux d'un brouillon sont
  gardés 30 jours, les autres restes 24 h ; cette purge n'a lieu qu'au démarrage du serveur. Les pièces jointes des workflows
  (`data/workflow-files`), en clair aussi, restent jusqu'à leur retrait ou à la suppression du workflow.

## Contrôles
- L'analyse statique est **conservatrice** (faux positifs assumés, ex. `.constructor`, `Image`, copie de `window`).
  Elle ne fait pas d'analyse de flux : la défense repose sur la combinaison AST + CSP à empreintes + iframe sandbox
  + test headless.
- Détection des secrets et données personnelles par motifs (regex) sur le code de l'outil, généré ou importé. Les données
  personnelles ne donnent qu'un avertissement par défaut.
- Test d'exécution : chargement + appel de `window.__forge.run` uniquement. Pas d'exploration de l'interface (clics),
  et la vérification de cohérence ne porte que sur la première feuille et sur une sortie tabulaire unique.
- Le rescan rejoue par défaut les contrôles statiques, de bibliothèques et de CSP. Le test d'exécution est optionnel,
  et les fichiers d'exemple ne sont plus disponibles au moment du rescan.
- Un outil archivé puis mis en quarantaine revient « publié » (et non « archivé ») lorsqu'il est rétabli.
- Pas de signature cryptographique des artefacts (seulement l'empreinte sha256 tracée).
- **Erreurs des outils.**
  - La surveillance ne voit que ce qui lève une erreur. Un résultat faux mais sans erreur (bouton sans effet, calcul
    erroné) n'est pas détecté : l'utilisateur doit le décrire dans la conversation.
  - Les outils publiés avant elle ne l'ont qu'à leur prochaine version.
  - La traduction en langage courant repose sur des motifs : elle donne une cause probable, pas un diagnostic certain.
  - Un outil peut lui-même envoyer de faux signalements. Le débit est limité et le contenu masqué, mais il n'est pas
    authentifié.

## LLM
- Une seule passe de questions par demande (3 au maximum). L'utilisateur peut ensuite corriger le plan, poser une question
  ou demander une modification dans la conversation.
- Le fournisseur simulé (`mock`) ne couvre que les scénarios de démonstration et de test.
- Tokens et coûts suivis pour chaque appel, mais en partie **estimés** : à 4 caractères par Token si le fournisseur ne les
  annonce pas, et au prix publié du modèle si le proxy ne donne pas le coût. Sans prix connu, pas de coût en dollars. Le
  CO2e est un ordre de grandeur.
- Budget par utilisateur seulement avec LiteLLM (porté par la clé virtuelle) : avec un autre fournisseur, la Forge ne
  plafonne pas la consommation.
- Le masquage des consignes cachées dans les fichiers repose sur des motifs : il réduit le risque d'injection sans le
  supprimer. Si le modèle lit les images ou les PDF, le contenu des fichiers d'exemple lui est transmis, sauf si
  l'administrateur impose le profil seul.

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

## Connecteurs et workflows
- Connecteurs en **lecture seule** (`GET`). L'écriture et l'envoi, avec confirmation de l'utilisateur, restent à faire.
- Pas de droits délégués Entra ID : un connecteur de ce type peut être déclaré, mais reste indisponible.
- Pas de validation par un administrateur avant la publication d'un outil qui utilise un connecteur.
- Planification des workflows par un petit orchestrateur interne, pour essai : heure du serveur, pas de dépendances entre workflows ni de nouvelles tentatives automatiques. La production passe par Rundeck (jeton par workflow, job exporté).
- L'exécution d'un workflow se fait dans un processus séparé, sans secret ni accès à la base, mais ce n'est pas un bac à
  sable du système d'exploitation. La protection vient du plan, qui ne contient pas de code, et du serveur, qui contrôle et
  réalise chaque effet.
