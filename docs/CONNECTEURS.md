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

## Le catalogue

C'est la DSI qui le gère, sur le modèle de la liste blanche des bibliothèques. L'utilisateur ne le modifie jamais.

**Une fiche par connecteur**, chacune avec son propre historique de versions, en base (tables `connectors` et
`connector_versions`). `config/connectors.yaml` ne sert que de valeur initiale, importée au premier démarrage.
Ensuite, tout se fait dans **Administration › Connecteurs** :

- **Liste** compacte, avec recherche (nom, fournisseur, identifiant) et filtres (actifs, coupés, indisponibles,
  retirés) : état, version de l'API, opérations, appels sur 30 jours, outils qui l'utilisent.
- **Fiche d'un connecteur**, en trois onglets :
  - *Opérations* : usage, outils concernés, et « Tester l'appel » ;
  - *Paramètres* : formulaire, ou YAML de ce seul connecteur en mode expert ;
  - *Historique* : versions avec la version de l'API, leur auteur et leur origine (formulaire, assistant, YAML,
    retour arrière), consultation et retour à une version.
- **L'état ne crée pas de version.** « Couper pour tous les outils » est un interrupteur d'urgence. « Retirer du
  catalogue » est restaurable.
- **Un connecteur créé est enregistré coupé.** On l'essaie, puis on l'active.
- **L'identifiant ne change jamais**, car les outils l'utilisent. Deux administrateurs ne peuvent pas s'écraser :
  l'enregistrement est refusé si une autre version a été enregistrée entre-temps.

Ci-dessous, les champs d'un connecteur, tels qu'en mode expert :

| Champ | Rôle |
|---|---|
| `id`, `name`, `provider`, `description` | identité affichée à l'administrateur, à l'utilisateur (panneau « Accès et données ») et à l'IA |
| `serviceTypes` | facultatif : types de service en mots simples (« Mail », « Messagerie », « Annuaire »…, 10 au plus). La palette des workflows les cherche avec le fournisseur et le nom ; sans effet sur les appels |
| `baseUrl` | adresse du service, **HTTPS obligatoire** |
| `apiVersion`, `docsUrl` | version de l'API décrite et lien vers sa documentation |
| `auth` | `none` · `api-key` (`in: header\|query`, `name`, `secret`) · `bearer` (`secret`) · `oauth2-client-credentials` · `oauth2-authorization-code` (voir « OAuth 2.0 ») · `entra-delegated` (`scopes`) |
| `skills` | facultatif : skills autorisés pour ce connecteur (sinon, tous ceux qui ouvrent l'accès « connecteurs ») |
| `usableBy` | facultatif : `apps`, `workflows`, `agents` — où le connecteur est utilisable. Absent : règle historique (`skills`, où les valeurs `workflows` et `agents` ouvrent le connecteur à ces outils), sinon partout |
| `timeoutMs`, `maxResponseKb` | délai et taille maximale de la réponse |
| `limits` | `perUserPerMinute`, `perUserPerDay` (quotas par utilisateur), `maxPerSecond` (débit total vers le fournisseur) |
| `operations[]` | voir ci-dessous |

Chaque opération décrit :

| Champ | Rôle |
|---|---|
| `id`, `label`, `description` | identifiant (`connecteur.operation` dans le code de l'outil) et libellés |
| `method`, `path` | `GET` (lecture) ou `POST`, `PUT`, `PATCH`, `DELETE` (modification). Chemin relatif ; `{nom}` est remplacé par l'entrée **obligatoire** de même nom (minuscules, chiffres, `_`), encodée. Toute autre variable (`{userId}`…) est refusée à l'enregistrement : la renommer comme une entrée, ou écrire dans le chemin la valeur fixe que donne la documentation (ex. valeur désignant l'utilisateur connecté). L'assistant rapproche lui-même `{userId}` de l'entrée `user_id` (ou de celle dont `param` vaut `userId`) |
| `effect` | `read` (GET) ou `write` (autres méthodes), obligatoirement cohérent avec la méthode. Une opération `write` n'est **jamais** ouverte aux applications ; dans un agent, l'utilisateur confirme **chaque** appel ; dans un workflow, elle n'est pas faite en simulation (résultat `simule: true`) et figure parmi les modifications confirmées au lancement réel. Elle n'est **jamais rejouée** après un échec (risque de doublon). La passerelle refuse elle-même une modification sans contexte d'écriture (`write_not_confirmed`) |
| `input` | entrées permises : `type` (`string`, `integer`, `number`, `boolean`), `required`, `minLength`, `maxLength` (200 par défaut), `pattern`, `enum`, `min`, `max`, `param` (nom envoyé à l'API), `in` (`query` par défaut, ou `body` : champ du corps JSON, pour une modification). **Tout autre paramètre est refusé.** |
| `output.pick` | **facultatif**. Sans lui, la réponse est transmise **en entier**. Avec lui, la réponse est restreinte aux champs listés (`total`, `items[].code`, `items[].adresse.ville`), sur décision de la DSI, par exemple pour une API interne qui renvoie plus que nécessaire. |
| `output.fields` | **facultatif** : description des champs utiles, pour l'IA qui écrit l'outil. Ne filtre rien. |
| `withFolderData` | `true` si l'opération peut servir dans un outil qui **lit aussi un dossier** : les données lues peuvent alors partir vers l'API. Valeur par défaut : `false`, et la déclaration est refusée. |
| `example` | entrée d'exemple : documentation pour l'IA et bouton « Tester l'appel » de la console |

Exemple livré : l'**Annuaire des entreprises** (`recherche-entreprises.api.gouv.fr`). C'est une API publique sans
authentification, avec deux opérations, `rechercher` et `a_proximite`. La réponse est transmise en entier : identité,
siège et établissements, dirigeants, finances, compléments.

Rien dans le code n'est propre à cette API : elle n'existe que dans le catalogue.

## Ajouter un connecteur avec l'assistant IA

**Administration › Connecteurs › Ajouter avec l'assistant IA.** Trois étapes, et rien n'est enregistré avant la dernière.

1. **Documentation**, sous l'une de ces formes :
   - un **lien** : page Swagger UI, Redoc ou équivalente, dont la Forge suit le lien vers la spécification qu'elle
     affiche ; spécification OpenAPI JSON ou YAML ; ou page de documentation ;
   - un **fichier** : OpenAPI ou Swagger (JSON, YAML), PDF, Word, PowerPoint, texte, XML, HTML ;
   - du **texte collé**.
2. **Fonctions à ouvrir.** L'IA dresse l'inventaire des fonctions :
   - libellés en français, recommandations et motifs, questions utiles ;
   - les fonctions que la Forge ne sait pas utiliser sont listées à part, avec leur motif (écriture, corps de requête,
     réponse non JSON…) ;
   - l'administrateur coche les fonctions à ouvrir, répond aux questions, et peut ajouter des consignes.
3. **Relecture et essai.** L'IA rédige la définition des seules fonctions retenues. Elle s'ouvre dans le formulaire :
   - chaque opération peut être **essayée réellement avant enregistrement** ;
   - le connecteur est créé **coupé**.

**Garde-fous**
- La documentation est traitée comme une **donnée**. Une consigne qui s'adresse à l'IA est ignorée et signalée.
- Pour une **spécification OpenAPI**, la technique est reprise de la spécification, jamais de l'IA : méthode, chemin,
  paramètres et contraintes (type, valeurs permises, bornes, format). Une fonction inventée est écartée. L'IA n'apporte
  que la présentation (libellés, description, champs utiles, exemple) et le choix des paramètres facultatifs.
- Tout passe par le **schéma du catalogue**. En cas de refus, l'IA reçoit la liste exacte des erreurs et corrige une
  fois. Ce qui reste est signalé dans le formulaire.
- **Accès :** l'assistant est réservé aux administrateurs. Ses appels à l'IA sont comptés dans leur consommation.
- **Conservation :** les analyses sont gardées 7 jours, visibles de leur seul auteur.

**L'assistant ne choisit pas :**
- **l'activation** : le connecteur reste coupé jusqu'à ce que l'administrateur l'active ;
- **`withFolderData`** : faux par défaut ;
- **la clé d'API** : l'assistant propose seulement le nom de la variable `CONNECTOR_…`, que l'administrateur renseigne
  dans le `.env` du serveur.

Sans assistant : **Créer sans assistant** ouvre le même formulaire, vide.

## Opérations qui renvoient un fichier (ADR-005)

Une lecture (`GET`) peut renvoyer un fichier : une pièce jointe de messagerie, un export, un document. Elle se déclare par
`output.file`, dans le formulaire (« Renvoie un fichier ») ou par l'assistant, qui reconnaît une réponse binaire ou un champ
`format: byte` dans une spécification OpenAPI.

```json
"output": { "file": { "field": "data", "encoding": "base64url", "nameField": "filename", "types": ["data", "office"], "maxKb": 10240 } }
```

| Clé | Rôle |
| --- | --- |
| `field` | Champ de la réponse JSON qui contient le fichier encodé. Absent : la réponse **est** le fichier (contenu brut). |
| `encoding` | `base64` ou `base64url` (Gmail, Google) ; obligatoire avec `field`, interdit sans. |
| `nameField` | Champ du nom du fichier, s'il existe. |
| `types` | Familles acceptées : `data` (CSV, TSV, texte, JSON, XML), `office` (Word, Excel, PowerPoint, OpenDocument), `pdf`. Toutes par défaut. |
| `maxKb` | Taille maximale, 10 240 Ko (10 Mo) au plus et par défaut. |

`pick` est interdit avec `file`.

**Contrôle par la Forge, quel que soit le type annoncé par le service.** Le type est reconnu d'après le contenu, et le nom
reçoit toujours l'extension de ce type. Sont refusés :
- les documents à macros (`vbaProject.bin`, types `macroEnabled`, `Basic/` ou `Scripts/` d'OpenDocument) ;
- les objets OLE ou ActiveX incorporés ;
- les anciens formats Office (`.doc`, `.xls`, `.ppt`) ;
- les PDF actifs (`/JavaScript`, `/Launch`, fichiers joints, `/RichMedia`, y compris dans les flux compressés) ;
- les images, archives, exécutables et tout autre type.

Un refus est une erreur « réponse illisible » (« Fichier refusé par la Forge : … »), tracée avec le motif ; le type d'un
fichier accepté est tracé (`connector_calls.file_type`).

**Ce que reçoit chacun :**
- **une application** : un objet `File` (`await forge.call(...)` → `r.name`, `r.type`, `r.size`, `await r.text()`…) ;
- **un workflow** : le fichier est déposé dans un emplacement (`save_to`, chemin facultatif `save_path`), sans écraser ; voir docs/WORKFLOWS.md ;
- **un agent IA** : la description du fichier et son texte extrait, jamais le fichier. Un classeur est rendu en CSV, feuille par feuille.

Dans la console, **Tester l'appel** décrit le fichier reconnu (nom, type, taille), sans en montrer le contenu. Une
opération qui devient (ou cesse d'être) une fonction « fichier » est un changement qui casse les outils existants.

## Quand l'API évolue

Chaque version d'un connecteur garde la **version de l'API** qu'elle décrit.

Quand le fournisseur publie une nouvelle version, ouvrez le connecteur, puis **Mettre à jour depuis la documentation** :
- l'assistant relit la nouvelle documentation et **garde les identifiants** des fonctions déjà ouvertes (même chemin) ;
- il signale celles qui ont **disparu** ;
- avant l'enregistrement, la Forge montre **ce qui change** :
  - les opérations ajoutées, retirées ou modifiées ;
  - les **changements qui peuvent casser un outil** : chemin, entrée retirée ou devenue obligatoire, type, réponse
    restreinte ;
  - les **outils publiés concernés**.

Le même calcul d'impact s'applique à toute modification faite dans le formulaire ou en YAML, et à un retour arrière.

Une nouvelle version s'applique **immédiatement** aux appels. Les outils publiés ne sont recontrôlés qu'au **rescan**, qui
met en quarantaine ceux qui appellent une opération retirée.

Pour faire cohabiter deux versions incompatibles de la même API pendant une transition, créez un **second connecteur**,
par exemple `geocodage-v2`. Les outils passent de l'un à l'autre à leur prochaine version.

## Secrets

Les clés d'API ne figurent jamais dans le catalogue, en base, dans le navigateur ni dans l'outil. Le catalogue ne contient
que le **nom** du secret, qui commence obligatoirement par `CONNECTOR_`. Ainsi, aucun connecteur ne peut emporter une clé
de la plateforme (`FORGE_SECRET`, clés des LLM).

**Saisie dans la console (recommandé).** La chaîne d'authentification de chaque connecteur propose « Saisir les
identifiants » : clé d'API, ou Client ID et Client secret OAuth. C'est possible dès la création, avant l'enregistrement.
- Les valeurs sont chiffrées en base (table `connector_secrets`, AES-256-GCM, clé dérivée de `FORGE_SECRET`).
- Le navigateur ne les relit jamais : seuls leur présence, leur date et leur auteur sont affichés. « Effacer » les retire.
- La fiche ne porte que leur référence `CONNECTOR_…`, créée automatiquement d'après l'identifiant du connecteur.
- Saisie, remplacement et effacement figurent au journal d'audit (`connector.secret.*`), sans la valeur.
- Changer `FORGE_SECRET` rend ces valeurs illisibles : il faut les ressaisir.

Une valeur saisie dans la console prime sur les sources ci-dessous, qui restent possibles :

| `secrets.provider` (`config/app.yaml`) | Source |
|---|---|
| `env` (par défaut) | variable d'environnement, par exemple `CONNECTOR_SIRENE_KEY=…` dans `.env`. Le fichier est relu quand il change, pour les seuls noms `CONNECTOR_…` : pas besoin de redémarrer. Une valeur du `.env` prime sur l'environnement du processus. |
| `azure-keyvault` | **prévu** : lecture dans Azure Key Vault avec l'identité de la Forge dans Entra ID. Tant que l'enregistrement n'existe pas, le fournisseur répond « non configuré » et les connecteurs concernés sont indisponibles. |

## OAuth 2.0 (RFC 6749)

La passerelle obtient le jeton et l'ajoute à l'appel (`Authorization: Bearer …`). L'outil, son code et l'IA ne voient
jamais aucun jeton. Code : `server/src/connectors/oauth.ts`.

```yaml
# Compte de la Forge (§4.4) : mêmes droits pour tous les utilisateurs
auth:
  type: oauth2-client-credentials
  tokenUrl: https://auth.editeur.fr/oauth/token
  clientId: forge-app                         # en clair, ou nom CONNECTOR_…
  clientSecret: CONNECTOR_PAIE_CLIENT_SECRET
  clientAuth: basic                           # basic (§2.3.1, recommandé) | body
  scopes: [paie.read]
  params: { audience: https://api.editeur.fr } # facultatif : audience, resource

# Compte de chaque utilisateur (§4.1 + PKCE S256, RFC 7636)
auth:
  type: oauth2-authorization-code
  authorizeUrl: https://auth.editeur.fr/oauth/authorize
  tokenUrl: https://auth.editeur.fr/oauth/token
  clientId: CONNECTOR_CRM_CLIENT_ID
  clientSecret: CONNECTOR_CRM_CLIENT_SECRET   # facultatif (client public, PKCE seul)
  scopes: [crm.read, offline_access]          # lecture ; offline_access pour garder la connexion
  revokeUrl: https://auth.editeur.fr/oauth/revoke   # facultatif (RFC 7009)
```

Règles communes :
- adresses en HTTPS ; secrets en `CONNECTOR_…` ; pas de redirection ; délai (15 s) et taille de réponse (64 Ko) bornés ;
- la Forge ne présente que des jetons `Bearer` (RFC 6750) ;
- si l'API refuse le jeton (401), la Forge en demande un neuf et réessaie **une seule fois** ;
- flux `implicit` et `password` non pris en charge (abandonnés par OAuth 2.1).

**Chaîne d'authentification dans la console.** Elle est vérifiée sur la définition affichée, **dès la création** et
avant tout enregistrement, quel que soit le type d'authentification. Elle apparaît dans la section « Accès au service » du
formulaire, et sur la fiche du connecteur :
- chaque secret `CONNECTOR_…` : présent ou absent sur le serveur, jamais sa valeur ;
- clé d'API ou jeton Bearer : où la clé est ajoutée à l'appel ;
- Client Credentials : « Obtenir un jeton » ;
- Authorization Code : adresse de retour, état de la connexion de l'administrateur, « Me connecter pour essayer » et
  « Me déconnecter ».

Si un « Tester l'appel » échoue faute de secret, le panneau d'essai affiche la chaîne avec ce qui manque.
Si un « Tester l'appel » demande le compte de l'administrateur, le panneau d'essai propose « Me connecter et relancer
l'essai ». Une connexion faite sur une fiche non enregistrée reste valable une fois la fiche enregistrée telle quelle.
Routes : `POST /api/admin/connectors/auth/{check,token,connect,disconnect}` avec `{ connector }`.

**Client Credentials.** Le jeton reste **en mémoire** du serveur, par connecteur, et se renouvelle une minute avant son
expiration. Une seule demande part à la fois. Console : « Tester l'obtention d'un jeton » (durée, étendues accordées).

**Authorization Code.** Chaque utilisateur autorise la Forge **une fois par service**. L'autorisation sert à tous ses
outils et à ses workflows :
- **Se connecter / Se déconnecter** : dans la panneau « Accès et données » de l’outil de chaque outil qui utilise le service, et dans
  **Préférences › Connexions aux services** (utile aux workflows, qui n'ont pas de zone d'accès). Si l'utilisateur est
  déjà connecté depuis un autre outil, la connexion est reprise telle quelle.
- **Sans connexion**, l'appel est refusé avec le code `consent_required`. L'outil affiche le message, et la zone d'accès
  met la ligne « Connexion » en avant.
- **Parcours.** Une fenêtre de la Forge (jamais l'outil, qui ne peut pas en ouvrir) appelle `/api/oauth/:connecteur/start`.
  Le serveur crée un `state` aléatoire, à usage unique, valable 10 min et lié à l'utilisateur, et un `code_verifier`. Il
  pose aussi un témoin `forge_oauth` (HttpOnly, SameSite=Lax) qui lie le parcours au navigateur. Le fournisseur renvoie
  ensuite vers `/api/oauth/callback`, où la Forge échange le code. La page de retour prévient l'interface puis se ferme.
- **Adresse de retour** à enregistrer chez le fournisseur : `<publicUrl>/api/oauth/callback`. `publicUrl` se règle dans
  `config/app.yaml` ; par défaut, `http://host:port` du serveur. La console l'affiche sur la fiche.
- **Stockage** : table `connector_tokens`, une ligne par utilisateur et par connecteur.
  - Jetons chiffrés en AES-256-GCM, avec une clé dérivée de `FORGE_SECRET` (comme les clés LiteLLM) ; changer
    `FORGE_SECRET` oblige tout le monde à se reconnecter.
  - Renouvellement par le jeton de rafraîchissement, rotation comprise. Si le fournisseur répond `invalid_grant`, ou si
    l'API refuse encore un jeton neuf, l'autorisation est effacée et l'utilisateur doit se reconnecter.
  - Si l'adresse du jeton, l'adresse d'autorisation, le client, les étendues ou les paramètres changent dans la fiche,
    les autorisations existantes ne valent plus.
- **Workflows** : ils utilisent la connexion de la personne qui les lance. Sans connexion, l'exécution échoue avec le
  message qui invite à se connecter.
- **Console** : nombre d'utilisateurs connectés, « Déconnecter tout le monde », « Me connecter pour essayer » (les essais
  des opérations utilisent alors l'autorisation de l'administrateur).
- **Import OpenAPI et assistant IA** : les flux `clientCredentials` et `authorizationCode` (ou `application` et
  `accessCode` en Swagger 2) sont reconnus. Les adresses de la spécification font foi, et les noms de secrets sont imposés.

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

- **Panneau « Accès et données »** : chaque service utilisé y figure (« Rechercher une entreprise — Annuaire des
  entreprises, interrogé par la Forge, en lecture »), avec sa source, ou le motif d'indisponibilité.
- **Pendant l'essai d'un outil en création** : les appels passent par la demande en cours, et seul son auteur peut les faire.
- **Outil téléchargé** : `forge.call` échoue avec le message « ouvrez l'outil dans la Forge ». Le reste de l'outil fonctionne.

## Routes

| Route | Rôle |
|---|---|
| `POST /api/tools/:id/connectors/call` | appel depuis un outil publié (`{ operation, input, version? }`) |
| `POST /api/sessions/:id/connectors/call` | appel pendant l'essai, réservé à l'auteur de la demande |
| `GET /api/connectors/describe?ops=a.b,c.d` | libellés et disponibilité, pour le panneau |
| `GET /api/admin/connectors` · `GET …/:id` · `GET …/:id/versions/:v` | liste, fiche, version |
| `POST /api/admin/connectors` · `PUT …/:id` (`baseVersion`) · `POST …/:id/restore` | création (coupée), nouvelle version, retour arrière : objet (`connector`) ou YAML (`yaml`) |
| `POST /api/admin/connectors/validate` | vérification sans enregistrement, avec l'impact sur la version en vigueur |
| `PUT /api/admin/connectors/:id/status` · `PUT …/:id/archived` | interrupteur d'urgence ; retrait du catalogue, restaurable |
| `GET /api/admin/connectors/:id/dependents` | outils (publiés ou en quarantaine) et workflows non archivés qui utilisent encore le connecteur |
| `DELETE /api/admin/connectors/:id` | suppression définitive d'une fiche **déjà retirée**, **refusée** tant qu'un outil publié ou un workflow non archivé l'utilise (rescan d'abord : les outils passent en quarantaine) : versions, connexions des utilisateurs, identifiants saisis dans la Forge que nul autre connecteur ne désigne, brouillons de l'assistant, historique d'appels ; l'identifiant redevient libre, l'audit garde la trace |
| `POST /api/admin/connectors/test` | essai par l'administrateur, éventuellement d'une définition non enregistrée (`connector`) |
| `POST /api/admin/connector-assistant` · `POST …/:id/build` · `GET`/`DELETE …/:id` | assistant : analyse (lien, fichier ou texte ; `connectorId` pour une mise à jour), définition, reprise |

## Pas encore fait

- **Écriture depuis une application** : refusée (seuls les agents, avec confirmation, et les workflows, au lancement
  réel confirmé, modifient un service). L'assistant d'import OpenAPI ne propose encore que les lectures : une
  opération de modification se déclare dans le formulaire (méthode, entrées « corps JSON »).
- **Validation par un administrateur avant publication** des outils qui utilisent un connecteur. Elle deviendra nécessaire
  avec les droits délégués, quand un outil partagé agira avec les droits de chaque utilisateur.
- **Entra ID** (droits délégués, consentement administrateur) et **Azure Key Vault**. Entra ID deviendra un préréglage de
  `oauth2-authorization-code` (adresses dérivées du tenant).
- OAuth 2.0 : authentification du client par `private_key_jwt` ou mTLS ; flux « device code ».
- **Traitement par lot.**
- **Fichiers** (ADR-005) : images, archives et envoi de fichiers vers un service.
