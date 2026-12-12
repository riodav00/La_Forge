# Connecteurs : interroger des API par la Forge

Mise en œuvre de la **phase 2** de l'ADR-001, sans Entra ID. Voir aussi [CAPACITES.md](CAPACITES.md) pour les dossiers et les réglages.

Un outil fabriqué par la Forge n'a toujours **aucun accès réseau** : sa CSP contient `connect-src 'none'`, et la règle
obligatoire `js.network` interdit `fetch` et `XMLHttpRequest`. Pour obtenir des données extérieures, il appelle une
**opération référencée** :

```js
const r = await forge.call('entreprises.rechercher', { q: 'la poste', per_page: 5 });
// r : la réponse JSON du service, complète
```

C'est le serveur de la Forge qui interroge l'API. L'outil ne connaît ni l'adresse ni la clé. Il reçoit la réponse en
lecture, complète, sauf si la DSI a décidé de la restreindre.

## Parcours d'un appel

```
outil (iframe, sans réseau)          interface de la Forge (hôte)           serveur de la Forge (passerelle)          API
forge.call('entreprises.rechercher') ─► vérifie que l'opération est déclarée ─► relit la déclaration DE LA VERSION SERVIE
                                                                               ├ catalogue : opération connue, connecteur actif
                                                                               ├ entrées : types, longueurs, formats, valeurs
                                                                               ├ quotas par utilisateur, débit vers le service
                                                                               ├ URL figée, sans redirection, délai borné  ───► GET
                                                                               ├ réponse bornée en taille, transmise       ◄───
                                                                               └ trace (connector_calls), sans contenu
```

## Le catalogue (`config/connectors.yaml`, puis versions en console)

C'est la DSI qui le gère, sur le modèle de la liste blanche des bibliothèques. L'utilisateur ne le modifie jamais.
Le fichier du dépôt sert de valeur initiale. La console (**Administration › Connecteurs**) enregistre des versions,
consultables et restaurables.

| Champ | Rôle |
|---|---|
| `id`, `name`, `provider`, `description` | identité affichée à l'administrateur, à l'utilisateur (panneau « Accès de cet outil ») et à l'IA |
| `baseUrl` | adresse du service, **HTTPS obligatoire** |
| `status` | `active` ou `disabled` (interrupteur d'urgence, aussi disponible en un clic dans la console) |
| `auth` | `none` · `api-key` (`in: header\|query`, `name`, `secret`) · `bearer` (`secret`) · `entra-delegated` (`scopes`) |
| `skills` | facultatif : skills autorisés pour ce connecteur (sinon, tous ceux qui ouvrent l'accès « connecteurs ») |
| `timeoutMs`, `maxResponseKb` | délai et taille maximale de la réponse |
| `limits` | `perUserPerMinute`, `perUserPerDay` (quotas par utilisateur), `maxPerSecond` (débit total vers le fournisseur) |
| `operations[]` | voir ci-dessous |

Chaque opération décrit :

| Champ | Rôle |
|---|---|
| `id`, `label`, `description` | identifiant (`connecteur.operation` dans le code de l'outil) et libellés |
| `method`, `path` | `GET` uniquement à ce stade. Chemin relatif ; `{nom}` est remplacé par l'entrée de même nom, encodée |
| `input` | entrées permises : `type` (`string`, `integer`, `number`, `boolean`), `required`, `minLength`, `maxLength` (200 par défaut), `pattern`, `enum`, `min`, `max`, `param` (nom envoyé à l'API). **Tout autre paramètre est refusé.** |
| `output.pick` | **facultatif**. Sans lui, la réponse est transmise **en entier**. Avec lui, la réponse est restreinte aux champs listés (`total`, `items[].code`, `items[].adresse.ville`), sur décision de la DSI, par exemple pour une API interne qui renvoie plus que nécessaire. |
| `output.fields` | **facultatif** : description des champs utiles, pour l'IA qui écrit l'outil. Ne filtre rien. |
| `withFolderData` | `true` si l'opération peut servir dans un outil qui **lit aussi un dossier** : les données lues peuvent alors partir vers l'API. Valeur par défaut : `false`, et la déclaration est refusée. |
| `example` | entrée d'exemple : documentation pour l'IA et bouton « Tester l'appel » de la console |

Exemple livré : l'**Annuaire des entreprises** (`recherche-entreprises.api.gouv.fr`). C'est une API publique sans
authentification, avec deux opérations, `rechercher` et `a_proximite`. La réponse est transmise en entier : identité,
siège et établissements, dirigeants, finances, compléments.

Rien dans le code n'est propre à cette API : elle n'existe que dans le catalogue. Pour en ajouter une autre, la DSI
ajoute un connecteur dans **Administration › Connecteurs**, en YAML, et l'essaie avec « Tester l'appel ».

## Secrets

Les clés d'API ne figurent jamais dans le catalogue, en base, dans le navigateur ni dans l'outil. Le catalogue ne contient
que le **nom** du secret, qui commence obligatoirement par `CONNECTOR_`. Ainsi, aucun connecteur ne peut emporter une clé
de la plateforme (`FORGE_SECRET`, clés des LLM).

| `secrets.provider` (`config/app.yaml`) | Source |
|---|---|
| `env` (par défaut) | variable d'environnement, par exemple `CONNECTOR_SIRENE_KEY=…` dans `.env` |
| `azure-keyvault` | **prévu** : lecture dans Azure Key Vault avec l'identité de la Forge dans Entra ID. Tant que l'enregistrement n'existe pas, le fournisseur répond « non configuré » et les connecteurs concernés sont indisponibles. |

## Authentification déléguée (Entra ID)

Un connecteur `auth: { type: entra-delegated, scopes: [...] }` (Microsoft Graph, API internes en droits délégués) peut
déjà être **déclaré**. Il reste **indisponible** tant que l'application de la Forge n'est pas enregistrée dans Entra ID :
- la console l'affiche avec son motif ;
- l'IA ne le propose pas ;
- les appels sont refusés.

## Gouvernance

| Niveau | Où | Effet |
|---|---|---|
| Plateforme | **Accès des outils** › interrupteur « Connecteurs du catalogue » (sinon `capabilities.connectors` dans `app.yaml`) | coupe tous les connecteurs |
| Connecteur | **Connecteurs** › « Couper pour tous les outils » | interrupteur d'urgence d'un service ; appels refusés immédiatement |
| Skill | **Accès des outils** › colonne « Connecteurs du catalogue » | l'IA ne propose les opérations qu'aux skills cochés ; `skills:` du catalogue peut restreindre davantage |
| Outil | `"capabilities": { "connectors": ["entreprises.rechercher"] }` dans le manifeste | chaque opération utilisée est déclarée ; contrôle `caps.declared` bloquant |

Les outils importés (skill `html-import`) restent limités aux dossiers et aux réglages, comme le prévoit l'ADR (N0 et N1).

**Contrôle `caps.declared`** pour les connecteurs (à la génération, à la publication et au rescan) :
- l'opération existe au catalogue et elle est permise ;
- chaque `forge.call('…')` désigne une opération **déclarée**, écrite **en toutes lettres** ;
- aucun accès indirect (`const c = forge.call`, `forge['call']`) ;
- aucune combinaison interdite avec la lecture d'un dossier ;
- le module embarqué est en **version 2**.

Les outils publiés avec la version 1 (dossiers et réglages seulement) restent conformes.

Couper ou retirer un connecteur refuse les appels **immédiatement**. Les outils qui l'utilisent ne passent en
quarantaine qu'au **rescan** (Règles de contrôle › Rescan), comme pour une bibliothèque révoquée.

## Suivi

- **Console › Connecteurs** : appels, erreurs et utilisateurs des 30 derniers jours par opération, outils qui l'utilisent,
  et bouton « Tester l'appel ». Ce bouton montre exactement ce que l'outil recevrait.
- **Table `connector_calls`** : date, utilisateur, outil ou demande en cours, opération, résultat, code HTTP, durée et volume.
  Jamais les paramètres ni la réponse.
- **Journal d'audit** : modifications du catalogue, coupures et tests (filtre « Catalogue des connecteurs »).

## Pour l'utilisateur

- **Panneau « Accès de cet outil »** : chaque service utilisé y figure (« Rechercher une entreprise — Annuaire des
  entreprises, interrogé par la Forge, en lecture »), avec sa source, ou le motif d'indisponibilité.
- **Pendant l'essai d'un outil en création** : les appels passent par la demande en cours, et seul son auteur peut les faire.
- **Outil téléchargé** : `forge.call` échoue avec le message « ouvrez l'outil dans la Forge ». Le reste de l'outil fonctionne.

## Routes

| Route | Rôle |
|---|---|
| `POST /api/tools/:id/connectors/call` | appel depuis un outil publié (`{ operation, input, version? }`) |
| `POST /api/sessions/:id/connectors/call` | appel pendant l'essai, réservé à l'auteur de la demande |
| `GET /api/connectors/describe?ops=a.b,c.d` | libellés et disponibilité, pour le panneau |
| `GET/PUT /api/admin/connectors`, `POST …/reset`, `GET …/versions/:v` | catalogue versionné |
| `PUT /api/admin/connectors/:id/status` | interrupteur d'urgence |
| `POST /api/admin/connectors/test` | essai par l'administrateur |

## Pas encore fait

- **Écriture et envoi** (`effect: create`, `send`) : ils demanderont une confirmation affichée par l'hôte, hors de
  l'iframe, et un jeton signé à usage unique (ADR, N2 et N3).
- **Validation par un administrateur avant publication** des outils qui utilisent un connecteur. Elle deviendra nécessaire
  avec les droits délégués, quand un outil partagé agira avec les droits de chaque utilisateur.
- **Entra ID** (droits délégués, consentement administrateur) et **Azure Key Vault**.
- **Traitement par lot.**
