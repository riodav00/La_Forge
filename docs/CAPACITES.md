# Capacités des outils : dossiers choisis, réglages conservés, espaces de stockage, impression et messages

Mise en œuvre du niveau **N1** de l'ADR-001 (« Capacités étendues des outils de la forge »).

Un outil fabriqué par la Forge reste par défaut **sans aucun accès** : pas de réseau, pas de disque, pas de stockage.
Il ne fonctionne qu'avec les fichiers que l'utilisateur dépose. Certains outils peuvent maintenant **déclarer**, dans leur
manifeste, des capacités facultatives :

| Capacité | Ce que l'outil obtient | Où c'est conservé |
|---|---|---|
| `local-folder` (emplacement en lecture) | les fichiers du premier niveau d'un dossier **choisi par l'utilisateur** (poste ou lecteur réseau), filtrés par extension | le lien vers le dossier est mémorisé **dans le navigateur de ce poste** (IndexedDB de l'interface), par utilisateur et par outil |
| `local-folder` (emplacement en enregistrement) | l'enregistrement de fichiers dans un dossier choisi par l'utilisateur, **sans jamais écraser** (`nom (2).xlsx`) | idem |
| `settings` | un objet JSON (64 Ko au plus) relu à chaque ouverture | **dans la Forge** (table `tool_contexts`) : il suit l'utilisateur sur tous ses postes |
| `print` | l'impression du navigateur (`window.print()`, papier ou PDF) | rien n'est conservé |
| `dialogs` | des messages et questions (`forge.notify`, `forge.confirm`) affichés **par la Forge**, au nom de l'outil | rien n'est conservé |
| `storage` (`stores`) | des **espaces de stockage** : données JSON (`forge.data`) ou fichiers (`forge.store`), personnels ou communs | **dans la Forge**, chiffrés (voir [Espaces de stockage](#espaces-de-stockage)) |

### Formulaires

Le bac à sable n'a pas `allow-forms` : le navigateur bloque l'envoi d'un formulaire **avant** l'évènement `submit`
(message « Blocked form submission » dans la console), si bien que le code d'un outil qui écoute `submit` ne serait
jamais appelé. La surveillance des erreurs (`server/src/sdk/forge-watch.js`, version 3) rejoue donc `submit` sur le
formulaire : bouton d'envoi (après validation des champs, et seulement si l'outil n'a pas empêché le clic), touche
Entrée dans un formulaire sans bouton d'envoi, `requestSubmit()`. Rien n'est jamais envoyé (`form-action 'none'`). Les
outils packagés avant cette version (surveillance 1 ou 2) restent conformes mais ne profitent du correctif qu'à leur
prochaine version.

### Impression et messages

Le bac à sable des outils (`sandbox allow-scripts allow-downloads`, iframe et en-tête) bloque sans bruit `window.print()`,
`alert()`, `confirm()` (qui répond toujours « non ») et `prompt()`. La permission `allow-modals` les ouvrirait toutes
ensemble. D'où deux capacités distinctes :

- **`print`** : la Forge ajoute `allow-modals` au bac à sable **de cet outil seulement**, dans l'en-tête servi
  (`toolSandbox`, `server/src/checks/csp.ts`) comme dans l'iframe (`frameSandbox`, `web/src/forgeHost.ts`). Le navigateur
  ne garde que les permissions accordées des deux côtés : l'en-tête, calculé par le serveur d'après la déclaration
  embarquée, fait foi. L'impression vers PDF équivaut à un téléchargement, déjà permis.
- **`dialogs`** : pas de permission du navigateur. Le SDK transmet le texte à l'hôte, qui l'affiche dans une fenêtre de
  la Forge intitulée « Question de l'outil « … » » : on ne peut pas la confondre avec un message de la Forge ou du
  navigateur (hameçonnage). Texte seul (2 000 caractères), libellés de boutons limités à 40 caractères, une fenêtre à la
  fois, 200 par ouverture de l'outil. Échap ou fermeture de l'outil = Annuler.
- **Règle `js.dialogs`** (politique, bloquante, peut être assouplie en avertissement) : `alert`, `confirm` et `prompt` sont
  refusés dans le code, ainsi que `print` s'il n'est pas déclaré. Une fonction, une variable ou un paramètre de l'outil
  portant le même nom n'est pas relevé. `prompt` n'a pas d'équivalent : une saisie se fait dans la page.
- **Import** : un outil qui appelle `window.print()` reçoit `"print": true` d'office, sans IA ni modification du code.
  `alert` et `confirm` sont confiés à la correction ciblée par l'IA (`forge.notify`, `await forge.confirm`).
- Ces deux capacités n'ont pas d'interrupteur général : elles ne donnent accès à aucune donnée. Le skill les ouvre.
- Un rescan applique `js.dialogs` aux outils déjà publiés : ceux qui utilisent ces fenêtres (qui ne fonctionnaient pas)
  passent en quarantaine, à corriger par une nouvelle version ou en assouplissant la règle.

La plupart des outils n'en ont pas besoin. Dans ce cas, rien ne change : ni déclaration, ni SDK, ni panneau.

## Parcours de l'utilisateur

1. Il ouvre un outil qui déclare un dossier. À droite de l'outil, le panneau **« Accès et données »** liste chaque emplacement
   avec son libellé (« Dossier des factures à traiter », lecture). Le panneau se replie en une fine barre pour laisser
   la place à l'outil ; il s'ouvre de lui-même tant qu'un réglage attend l'utilisateur (dossier à choisir ou à
   autoriser, connexion à un service, espace commun à remplir, accès modifiés par une nouvelle version), et la barre
   repliée affiche le nombre de réglages en attente. Ouvert ou replié : mémorisé par outil sur le poste.
2. Il clique sur **Choisir le dossier** (ou directement sur le bouton de l'outil). Le sélecteur de Chrome ou d'Edge s'ouvre.
   Chrome affiche sa propre demande d'autorisation.
3. À l'ouverture suivante sur **ce poste**, le dossier est retrouvé. Chrome peut redemander l'autorisation : un clic sur **Autoriser** suffit.
4. Sur **un autre poste**, aucun dossier n'est relié : il n'existe pas de chemin à reprendre. Le panneau rappelle le nom du dossier
   choisi ailleurs (« sur un autre poste : Factures 2026 ») pour aider l'utilisateur à le retrouver.
5. Les **réglages**, eux, sont retrouvés sur tous les postes. **Effacer mes réglages** supprime ce que la Forge conserve pour cet outil.

## Fonctionnement

```
LLM ──► manifeste { capabilities } ──► packaging : déclaration JSON + SDK (empreinte dans la CSP)
                                                         │
                           contrôles : caps.declared (bloquant, non désactivable) + CSP + exécution
                                                         │
Interface (origine de la Forge)                 iframe sandbox (origine opaque, connect-src 'none')
┌───────────────────────────────┐   postMessage  ┌──────────────────────────────┐
│ ForgeHost (web/src/forgeHost) │◄──────────────►│ SDK « forge » (embarqué)      │
│ - capacités lues sur le       │                │ forge.files('entree')         │
│   SERVEUR, jamais dans l'outil│                │ forge.save('sortie', nom, …)  │
│ - sélecteur de dossier        │                │ forge.settings.get()/set()    │
│ - IndexedDB : dossiers reliés │                └──────────────────────────────┘
│ - API : réglages, traces      │
└───────────────────────────────┘
```

- **Déclaration** : `server/src/core/capabilities.ts` (schéma, empreinte, extraction). Bloc
  `<script type="application/json" data-forge-capabilities>` inséré par le packaging. Toute déclaration ou tout SDK écrit par le LLM est retiré.
- **SDK** : `server/src/sdk/forge-sdk.js`, inséré tel quel. Son empreinte est vérifiée à chaque contrôle et au rescan.
  L'objet global `forge` est figé et non remplaçable.
- **Contrôle `caps.declared`** : `server/src/checks/capabilities.ts`. Ce contrôle est obligatoire et bloquant. Il reste exécuté
  même si une politique enregistrée en base ne le contient pas. Il vérifie que :
  - chaque appel désigne un emplacement **déclaré**, nommé **en toutes lettres** (`forge.files('entree')`) ;
  - le mode d'accès est respecté (`files` sur un emplacement en lecture, `save` sur un emplacement en enregistrement) ;
  - l'outil ne fait aucun accès indirect (`const f = forge`, `forge['files']`, `window.forge`, affectation) ;
  - les réglages ne sont utilisés que s'ils sont déclarés ;
  - le SDK n'a pas été modifié et la déclaration est unique.
- **Hôte** : `web/src/forgeHost.ts`. Il n'écoute que **son** iframe (`e.source`, origine `null`). Il applique les limites suivantes :
  - lecture du **premier niveau** uniquement (les fichiers `.` et `~$` sont ignorés), 1 000 fichiers au plus ;
  - enregistrement sans écrasement, avec un nom nettoyé (pas de chemin, pas de nom réservé Windows) ;
  - extensions autorisées : `.xlsx .xls .ods .csv .tsv .txt .md .json .xml .pdf .docx .pptx .png .jpg .jpeg` ;
  - 100 Mo par fichier et 500 enregistrements par ouverture.
- **Contexte serveur** : `server/src/http/contextRoutes.ts`. Les capacités sont relues dans la version servie de l'outil.

  | Route | Rôle |
  |---|---|
  | `GET /api/tools/:id/context` | renvoie les capacités, les réglages, les noms des derniers dossiers et un indicateur « accès modifiés » |
  | `PUT …/context/settings` | enregistre les réglages : taille limitée ; refus si les capacités ne les déclarent pas ou si un secret est détecté (motifs `data.secrets`) |
  | `POST …/context/events` | trace les opérations dans le journal d'audit `tool.folder.*` : nombre de fichiers et volume, jamais le contenu ni les noms de fichiers |
  | `DELETE …/context` | supprime le contexte (« Effacer mes réglages ») |

- **Nouvelle version d'un outil** : l'empreinte des capacités fait partie de la clé des dossiers mémorisés. Si une version demande
  des accès différents, les dossiers reliés sont oubliés et l'utilisateur les choisit à nouveau.

## Espaces de stockage

Un outil peut conserver des données dans la Forge, dans des **espaces** qu'il déclare (6 au plus) :

```json
"stores": [
  { "id": "parametrage", "type": "data",  "scope": "shared", "edit": "owner", "label": "Paramétrage", "required": true },
  { "id": "documentation", "type": "files", "scope": "shared", "label": "Documentation", "accept": [".pdf"] },
  { "id": "clients", "type": "data", "scope": "user", "label": "Mes clients", "personal": true }
]
```

| Champ | Sens |
|---|---|
| `type` | `data` : éléments JSON (un objet par élément, 256 Ko au plus) ; `files` : fichiers (types limités par `accept`, parmi les extensions permises en écriture) |
| `scope` | `user` : chaque utilisateur a son propre espace ; `shared` : un seul espace pour tous les utilisateurs de l'outil |
| `edit` | espaces communs : `owner` (défaut, seul le concepteur de l'outil le modifie, les autres le lisent) ou `users` (tous le modifient) |
| `required` | l'espace doit être rempli avant usage : le panneau le signale (« À remplir ») |
| `personal` | contient des données personnelles : badge dans le panneau |

**Stockage.** Éléments : table `tool_records`, chaque élément chiffré (AES-256-GCM, clé dérivée de `FORGE_SECRET`) avec un
numéro de version. Fichiers : sur disque sous `data/tool-files/<outil>/`, chiffrés avec une clé propre à chaque fichier
(elle-même chiffrée en base, table `tool_files`), empreinte SHA-256 vérifiée à la lecture. Écriture concurrente : la version
lue est renvoyée, un écart est refusé (409) au lieu d'écraser. Quotas réglables en console (par défaut : fichier 10 Mo,
espace commun 50 Mo, espace personnel 20 Mo par outil, 10 000 éléments par espace). Les écritures dans un espace commun
sont tracées (`tool.store.*`). Supprimer l'outil supprime ses espaces ; au démarrage, les fichiers orphelins sont effacés.

**Panneau « Accès et données ».** Pour chaque espace : portée, occupation et quota. Le concepteur (ou tous, si `edit: users`)
y dépose les fichiers d'un espace commun et saisit ses éléments (éditeur JSON) sans écran dédié dans l'outil ; chacun peut
exporter ses données (JSON) et **Effacer mes données**. Après une modification depuis le panneau, l'outil est rechargé.

**Essai pendant la création** : les espaces fonctionnent en mémoire et rien n'est conservé.
**Outil téléchargé** : pas d'espaces (le SDK le signale à l'outil).
**Workflows** : étapes « Lire un espace d'outil » et « Écrire dans un espace d'outil », avec les droits du propriétaire
du workflow (voir [WORKFLOWS.md](WORKFLOWS.md)).

| Route | Rôle |
|---|---|
| `GET /api/tools/:id/stores` | espaces, droits, occupation, « à remplir » |
| `GET/POST /api/tools/:id/stores/:store/records`, `GET/PUT/DELETE …/records/:rid` | éléments (`where` JSON, `limit`, `offset` ; `expectedVersion`) |
| `GET/POST /api/tools/:id/stores/:store/files`, `GET/DELETE …/files/:fid` | fichiers (dépôt multipart) |
| `GET /api/tools/:id/stores/:store/export`, `DELETE /api/tools/:id/stores/:store` | export JSON, vider |

Les droits sont relus côté serveur d'après la version servie de l'outil (`?version=`). Cette version vient du navigateur,
donc une version antérieure ne donne jamais plus que l'actuelle (`usableCapabilities`). Pour qui n'est ni concepteur ni
administrateur, elle n'a droit qu'aux espaces et aux opérations de connecteurs que la version actuelle déclare encore, avec
les règles actuelles. Contrôle `caps.declared` :
`forge.data('id')` et `forge.store('id')` exigent un identifiant écrit en toutes lettres, un espace déclaré, du bon type.

## API du SDK (pour le prompt et les relecteurs)

```js
await forge.ready();                    // { hosted, folders: 'native'|'browser', settings: 'server'|'memory', dialogs: 'host'|'browser' }
forge.slot('entree');                   // { id, label, access, accept } ou null
const fichiers = await forge.files('entree');               // File[], premier niveau, filtré par accept
const r = await forge.save('sortie', 'resultat.xlsx', data); // Blob | ArrayBuffer | Uint8Array | string → { name, where }
const reglages = (await forge.settings.get()) || {};
await forge.settings.set({ ...reglages, remise: 10 });
await forge.notify('Fichier enregistré.');                   // "dialogs": true ; résolue à la fermeture du message
const ok = await forge.confirm('Remplacer ?', { ok: 'Remplacer', cancel: 'Garder' }); // true / false
const clients = forge.data('clients');                       // "stores" : espace de données
const items = await clients.list({ where: { ville: 'Lyon' }, limit: 100 });   // tableau ; page() renvoie { items, total }
const c = await clients.put({ nom: 'Durand' });              // { id, version } ; put({ ...item }) renvoie _version : refus si modifié entre-temps
await clients.remove(c.id);
await clients.putMany(liste);                                 // SDK 5 : plusieurs éléments en une demande (1 000 au plus)
await clients.replaceAll(liste);                              // SDK 5 : remplace tout le contenu ; tout ou rien
const doc = forge.store('documentation');                    // espace de fichiers
const liste = await doc.list();                              // [{ name, size, type, updatedAt }]
const pdf = await doc.read('guide.pdf');                     // File
await doc.write('export.csv', texte);                        // remplace le fichier du même nom
const r = await forge.workflow('id').run({ mois: '2026-01' }); // SDK 9, "workflows" : { status, outputs, message, runId }
const r2 = await forge.workflow('id').status(r.runId);       // relit une exécution (traitement long)
```

### Workflows lancés par l'application (SDK 9, ADR-004)

Une application peut lancer un workflow de son concepteur (`"workflows": ["id"]` dans le manifeste, capacité
`workflow` du skill, ouverte quand les workflows sont activés). Routes : `server/src/http/appWorkflowRoutes.ts`,
règles : `server/src/workflows/appRuns.ts`.

- **Droits de l'utilisateur.** L'exécution tourne avec les droits de celui qui utilise l'application : ses connexions,
  ses quotas, et ses dossiers. Pour chaque emplacement, il prend le dossier de l'auteur s'il lui est ouvert, ou choisit
  le sien dans le panneau « Accès et données » (table `workflow_user_bindings`, propre à lui). Hors de l'application,
  le workflow reste réservé à son auteur.
- **Accord.** Si le workflow enregistre des fichiers ou modifie un service, la Forge demande l'accord de l'utilisateur
  au premier lancement de chaque ouverture de l'outil (« Question de la Forge »).
- **Suivi.** La Forge affiche un bandeau au bas de l'outil : étapes, durée, arrêt. L'outil n'en voit rien ; il reçoit
  le résultat : statut, message et `outputs` (étapes « output » du plan).
- **Traitement long** (au-delà de 60 s) : l'outil reprend la main avec `{ status: 'running', runId }`. La Forge garde le
  suivi. À la fin, elle prévient l'utilisateur par un avis dans la page ou une notification du navigateur, avec un lien
  vers l'application (`GET /api/workflows/app-alerts`).
- **Essai** (demande en cours) : le workflow tourne en **simulation**, rien n'est écrit.
- **Contrôles** : `forge.workflow('…')` avec l'identifiant écrit en toutes lettres, déclaré, connu et non archivé ; SDK 9
  au moins. Le serveur vérifie à chaque appel que le workflow est déclaré par la version de l'outil et appartient à son
  concepteur.

SDK version 9 (`forge-sdk.js`). Les versions 1 à 8 (`forge-sdk-1.js` … `forge-sdk-8.js`) restent acceptées par
empreinte. Chaque capacité exige la version qui l'a introduite (`SDK_MIN_VERSION` : connecteurs 2, messages 3, espaces 4,
agents 6, workflows 9).

La version 5 ajoute l'enregistrement groupé, `putMany` et `replaceAll` (route `POST …/records/batch`). L'enregistrement
se fait en une seule transaction, tout ou rien : si un élément est refusé, rien n'est modifié, pas même le vidage de
`replaceAll`. Les contrôles sont ceux de `put` (droits, identifiant, taille, nombre d'éléments, volume, version
attendue), plus une limite de 1 000 éléments par lot. Un espace commun est tracé une fois par lot. Mesure : remplacer
350 tâches prend 56 ms en lot, contre 6,6 s élément par élément. Un outil publié avec le SDK 4 n'en profite qu'à sa
prochaine version.

**Sans hôte**, le SDK se replie sur des mécanismes du navigateur. Cela couvre l'outil téléchargé, Firefox, Safari et l'exécution de test :

| Fonction | Repli |
|---|---|
| `files` | sélecteur de dossier du navigateur (`webkitdirectory`) |
| `save` | téléchargement |
| `settings` | réglages en mémoire |
| `notify`, `confirm` | fenêtres du navigateur (`alert`, `confirm`) : elles fonctionnent hors de la Forge |
| `data`, `store` | aucun : la promesse est rejetée (« ouvrez l'outil dans la Forge ») |

L'outil fonctionne donc partout.

## Activer ou couper

| Niveau | Où | Effet |
|---|---|---|
| Plateforme | console « Accès des outils », sinon `config/app.yaml` → `capabilities.localFolders`, `capabilities.settings`, `settingsMaxKb`, `storage` et ses quotas (`storageFileMaxMb`, `storageSharedMaxMb`, `storageUserMaxMb`, `storageMaxRecords`, `storageRecordMaxKb`) | Interrupteur général. Couper une capacité fait échouer `caps.declared` pour les outils qui l'utilisent : un **rescan** les met en quarantaine. |
| Skill | console « Accès des outils », ou `capabilities: [local-folder, settings]` dans `skill.yaml` | Le LLM n'est informé du SDK que si le skill le permet. La clarification n'écarte plus « dossier » ou « mémoriser » pour ces skills. |
| Outil | `"capabilities"` dans le manifeste produit par le LLM | Uniquement si la demande validée le justifie. |

Activées par défaut : `html-app` (avec les connecteurs), `html-import`, `html-redesign` (dossiers et réglages seulement).
Impression et messages : les trois mêmes skills (`print`, `dialogs`). Espaces de stockage : `html-app` dans le
dépôt (`storage`), **coupés par défaut** au niveau de la plateforme.

> Seules les capacités écrites dans la version courante du skill s'appliquent. Une version enregistrée en console avant
> cette évolution n'a pas le champ `capabilities` : elle n'ouvre aucun accès. Il faut alors les ajouter en console, ou
> réinitialiser le skill depuis le dépôt.

## Console d'administration : onglet « Accès des outils »

- **Interrupteurs généraux** : dossiers, réglages, taille maximale des réglages, espaces de stockage et leurs quotas. Ils sont enregistrés en base et remplacent
  `config/app.yaml`, auquel on peut revenir. Fermer un accès signale qu'il faut relancer le rescan pour mettre en
  quarantaine les outils publiés qui l'utilisent.
- **Accès ouverts par skill** : une case par accès. Chaque changement crée une nouvelle version du skill.
- **Outils qui déclarent des accès** : emplacements et extensions, nombre d'utilisateurs ayant un contexte, lectures et
  enregistrements des 30 derniers jours, et « Effacer les contextes » pour tous les utilisateurs d'un outil.
- **Journal d'audit** : filtres « Accès aux dossiers » (`tool.folder.*`) et « Interrupteurs d'accès » (`capabilities.*`).

| Route | Rôle |
|---|---|
| `GET /api/admin/capabilities` | état complet de l'onglet |
| `PUT /api/admin/capabilities` | enregistre les interrupteurs généraux |
| `POST /api/admin/capabilities/reset` | revient aux valeurs de `app.yaml` |
| `PUT /api/admin/skills/:id/capabilities` | règle les accès d'un skill (nouvelle version) |
| `DELETE /api/admin/tools/:id/contexts` | efface les contextes de tous les utilisateurs d'un outil |

## Navigateurs et déploiement

- **Chrome et Edge** (Chromium) : accès natif aux dossiers (API *File System Access*), mémorisation des dossiers et lecteurs réseau mappés.
- **Firefox et Safari** : mode de repli (choix des fichiers et téléchargement à chaque fois).
- L'API n'est disponible qu'en **contexte sécurisé**. Sur le poste du développeur, `http://localhost` suffit. Le **serveur central**
  devra être servi en **HTTPS**, sinon le mode de repli s'applique partout.
- Chrome refuse d'office les dossiers système sensibles : racine du disque, `C:\Windows`, `Program Files`, etc.
- **Plus tard, facultatif : stratégies de groupe (GPO)**. Chrome et Edge disposent de stratégies d'entreprise qui restreignent
  l'API aux seuls sites autorisés, par exemple `FileSystemReadAskForUrls`, `FileSystemWriteAskForUrls` ou `DefaultFileSystem…Setting`.
  Elles permettent d'autoriser la Forge et elle seule à demander un dossier. Elles ne sont pas nécessaires au fonctionnement.

## Connecteurs (phase 2)

Les API interrogées par la Forge (`forge.call`) sont décrites dans [CONNECTEURS.md](CONNECTEURS.md).

## Ce qui n'est pas encore fait

- Écriture et envoi par les connecteurs, avec confirmation de l'utilisateur.
- Validation par un administrateur des outils qui utilisent un connecteur.
- Authentification Entra ID (droits délégués) et Azure Key Vault.
- Traitement par lot.
