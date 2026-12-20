# Agents IA

Le module s'appelait « Studio » : le nom reste dans le code (dossier `server/src/studio`, routes `/api/studio`,
adresses `/studio/…`, tables `agent_*`, réglage `studio.enabled`) ; l'interface dit partout « Agents IA ».

Décisions et raisons : [ADR-003](ADR-003-STUDIO.md). Ce document décrit ce qui est en place et comment l'essayer.

## Principe

Un **agent** est un assistant IA décrit par une **fiche** (données JSON, jamais du code) : consignes, usages, outils,
garde-fous. Le modèle de confiance raisonne et calcule (lecture de documents, interpréteur de code chez le fournisseur) ;
**la Forge contrôle les actions** : droits, confirmation des écritures, plafonds, budget, garde-fous de sortie et trace.

| Élément | Où |
| --- | --- |
| Fiche, vérification sans IA | `server/src/studio/spec.ts` |
| Score de confiance (0–100, sans IA) | `server/src/studio/trust.ts` |
| Tables, versions, conversations chiffrées | `server/src/studio/store.ts` |
| Appel au modèle (API Responses via LiteLLM, repli chat/completions, simulation) | `server/src/studio/provider.ts` |
| Outils de la Forge (connecteurs, espaces de stockage) | `server/src/studio/tools.ts` |
| Boucle d'exécution, confirmation, garde-fous | `server/src/studio/runtime.ts` |
| Consigne système | `prompts/agent.execution.yaml` |
| Assistant de création | `server/src/studio/assistant.ts` (tâche de fond, étapes, contrôles), `server/src/studio/design.ts` (catalogue, consigne), `prompts/agent.conception.yaml`, `web/src/pages/agentAssistant.tsx` |
| Contrôles avant publication (cas d'essai, attaques) | `server/src/studio/checks.ts`, `web/src/pages/agentChecks.tsx` |
| Impact d'une modification (workflows, applications) | `server/src/studio/impact.ts`, `server/src/workflows/agentRefs.ts`, `web/src/pages/agentImpact.tsx` |
| API | `server/src/studio/routes.ts` |
| Interface | `web/src/pages/StudioPage.tsx`, `web/src/agentChat.tsx`, onglet d'administration « Agents IA » |

## Ouvrir les agents IA

Fermé par défaut. Administration › Agents IA › « Agents IA ouverts aux utilisateurs » (ou `studio.enabled: true` dans
`config/app.yaml`). La carte « Créer un agent IA » apparaît alors dans « Créer un outil », le filtre « Agents IA »
dans « Mes outils » (où les agents sont rangés avec les applications et les workflows : provenance, archivés,
recherche), et l'accès « Agents IA » devient utilisable par le skill `html-app` (Administration › Accès des
outils). Il n'y a plus d'entrée « Studio » dans le menu : `/studio` mène à « Mes outils » filtré sur les agents.

## Créer et essayer un agent

1. « Créer un outil » › carte « Créer un agent IA » (ou « Assistant de conception ») : même déroulé que pour les
   applications et les workflows, en pleine page. Les fichiers se joignent au trombone ou par glisser-déposer, à tout
   moment de la conversation.
   - **Analyse** : vous décrivez l'agent et joignez des fichiers d'exemple de ce qu'il recevra (une facture, un
     courrier… ; mêmes formats et limites que pour les applications). L'IA les lit (ou leur résumé, selon le modèle),
     pose au besoin des questions (2 séries au plus), puis propose une fiche. La Forge la restreint à ce qui est ouvert
     (services, espaces, capacités du modèle), la vérifie et la note.
   - **Agents similaires** (nouvel agent, première analyse) : comme pour les applications, la Forge cherche parmi les
     agents que vous pouvez utiliser (les vôtres, ceux partagés avec vous, ceux du catalogue ; jamais l'agent privé
     d'un autre) ceux qui sont proches de la demande : mots (BM25) et sens (vecteurs, clé de la plateforme), fusionnés
     par rang réciproque. L'IA de conception retient ceux qui répondent vraiment au même besoin, avec ce qui est proche
     et ce qui diffère. Sa proposition attend : « Ouvrir et l'essayer », « Voir la documentation », ou « Aucun ne
     convient : créer quand même ».
   - **Validation** : vous lisez la proposition (usages, accès, résultat rendu, consignes, score, **essais prévus**, et
     pour une modification ce qu'elle casserait dans les workflows et applications qui utilisent l'agent) ; « C'est bien
     ça » ou vous demandez un changement.
   - **Création** et **Sécurité** : la Forge revérifie la fiche sans IA (accès ouverts, écritures confirmées, droits
     sur les services et espaces, aucun mot de passe ni clé dans les consignes, score de confiance), puis crée l'agent.
     Étape à part entière : les contrôles et le détail du score de confiance s'affichent, puis « Essayer l'agent ».
   - **Essais** : l'IA propose avec la fiche 1 à 3 cas d'essai (une demande, le fichier d'exemple qui sert, et les
     valeurs attendues lues dans ce fichier). À la création, ils deviennent les cas de l'onglet « Contrôles » et sont
     rejoués aussitôt avec les attaques de la Forge, chacun comme une étape visible pendant qu'elle se joue
     (« Essai : … », « Attaque : … », ✓ ou ✗ et son explication) ; le message de création les reprend en deux listes,
     cas d'essai et attaques, chacune avec son compteur.
   Chaque étape s'affiche avec sa durée habituelle (moyenne des derniers appels au même modèle) ; le traitement
   continue si l'on quitte la page et peut être arrêté ou relancé. La conversation est enregistrée
   (`agent_drafts`, fichiers sous `data/studio-files/`) et reprise par l'onglet « Modifier en discutant » de l'agent,
   où une proposition validée devient une nouvelle version. Aussi, sous l'accueil : « Partir d'une fiche vierge » ou
   un exemple (comme « Partir d'une page blanche » pour les workflows).
   Prompt : `prompts/agent.conception.yaml`, code : `server/src/studio/assistant.ts`.
2. **Documentation et fiche** : à chaque version (assistant, éditeur, création), l'IA rédige en arrière-plan la
   documentation fonctionnelle de l'agent (prompt `agent.documentation`, sections imposées), puis sa fiche
   technico-fonctionnelle (prompt `agent.fiche`, même format que celle des applications), vectorisée avec la clé de la
   plateforme : c'est elle que lit la recherche des agents similaires. Onglet « Documentation » : la documentation
   (tous ceux qui peuvent utiliser l'agent), la fiche et « Rédiger à nouveau » (concepteur). Les fiches manquantes se
   rédigent avec celles des applications (Administration › Service IA › « Rédiger les fiches manquantes »).
   Code : `server/src/studio/docs.ts` (table `agent_docs`).
3. Page d'un agent, disposée comme celle d'une application : barre en haut (nom, version, partage, score de confiance
   en pastille, boutons des volets), **essai au centre** (une conversation réelle avec la version enregistrée,
   reprise à la visite suivante ; « Nouvelle conversation » repart de zéro ; documents par glisser-déposer si l'agent
   les lit), panneau **« Accès et données »** entre les deux (le même que pour une application : services appelés,
   espaces de stockage, et les connexions personnelles qu'ils demandent, avec « Se connecter » ; repliable en fine barre,
   il s'ouvre de lui-même quand une connexion manque), volet à droite à onglets :
   - Assistant : « Modifier en discutant » (la conversation de conception) ;
   - Réglages : Vue d'ensemble (nom, usages, et pour chacun ses réglages : accueil et questions proposées en
     conversation, forme du résultat en résultat structuré, complément de consignes), Consignes,
     Données et outils (capacités du modèle, connecteurs ouverts aux agents, espaces de stockage de vos
     applications), Garde-fous (confirmation des écritures, plafonds, modèle) ; « Enregistrer » apparaît dans la barre ;
   - Confiance : le détail du score, chaque facteur expliquant comment l'améliorer ;
   - Documentation, Versions, Infos (partage, intégration dans une application, archivage, suppression).
4. Le score de confiance se recalcule à chaque modification (pastille de la barre et onglet « Confiance »).

**Modèle d'un agent.** La Forge le choisit selon ce que fait l'agent : avec l'interpréteur de code, un modèle déclaré
coché « Agents » et « Interpréteur de code » ; sinon un modèle coché « Agents » (Administration › Service IA › Modèles
et usages, voir CHANGER-DE-LLM.md). Le champ « Modèle imposé » de l'onglet Réglages, à laisser vide en général, passe
devant s'il est sur la clé de la Forge et ouvert à celle de l'utilisateur.

Un service qui demande la connexion personnelle de l'utilisateur (OAuth 2.0 Authorization Code, ex. Gmail) et qui
n'est pas connecté : l'appel échoue (`consent_required`), et la conversation affiche « Se connecter à « … » » (une
fois par service et par réponse, message `connect`) ; une fois connecté, on renvoie son message. La connexion est
celle de l'utilisateur, partagée par tous ses outils et agents (Préférences).

**Accès hérités.** Ce qu'un agent utilise (services, connexions personnelles, espaces de stockage), dans sa version
en vigueur, est hérité par ce qui l'utilise, relu à chaque ouverture (sans republier) :
- **application** : le panneau « Accès et données » détaille sous la ligne de l'agent ce qu'il lit ou modifie ; ses
  connexions personnelles rejoignent celles de l'application (« Se connecter », compte « à régler ») ; la
  documentation et le journal de fabrication les citent ;
- **workflow** : un agent n'y modifie rien, il n'hérite donc que des lectures. Le panneau de lancement liste les
  « Connexions nécessaires » (services du workflow et de ses agents) ; « Tester » et « Exécuter » attendent qu'elles
  soient faites, et le serveur refuse le lancement sinon (`connection_required`). Code : `server/src/workflows/connections.ts` ;
- **modification de l'agent** : un service ou un espace ajouté est signalé avant d'enregistrer, avec les applications
  et workflows qui en hériteront et les connexions que leurs utilisateurs devront faire (confirmation, comme une
  modification qui casse). Code : `agentNeeds` (`server/src/studio/lookup.ts`), `server/src/studio/impact.ts`.

Un connecteur n'est proposé aux agents que si son champ `skills` est absent ou contient `agents` (l'administration
choisit où un connecteur est utilisable : applications, workflows, agents).

## Intégrer un agent à une application

L'IA qui fabrique l'application connaît les agents de l'auteur et ceux du catalogue. Dans le manifeste :
`"capabilities": { "agents": ["<identifiant>"] }`, puis, avec le SDK 6 :

```js
// Conversation : dessinée PAR LA FORGE au-dessus de l'élément ; l'application ne la voit pas.
const chat = forge.agent('<identifiant>').chat(document.getElementById('assistant'), {
  title: 'Assistant',
  context: { dossier: 'D-2026-001' },          // transmis à l'agent (16 Ko au plus)
  onResult: (r) => { /* r.text, r.data : ce que l'utilisateur a choisi d'« Envoyer à l'application » */ },
});

// Résultat structuré : paramètres (et documents) → objet de la forme fixée par la fiche (r.data) ;
// un agent sans cet usage rend un texte rédigé (r.text).
const r = await forge.agent('<identifiant>').run({ texte: '…' });   // r.text, r.data
```

Contrôles à la publication : l'agent doit être déclaré, exister et ne pas être archivé (`caps.declared`) ; une
application qui déclare un agent ne peut pas écrire dans un espace commun modifiable par tous (`agent.capture` :
les conversations ne doivent pas être recopiées au vu des autres utilisateurs).

## Usages : conversation, résultat structuré, ou les deux

Une fiche ouvre un ou deux **usages** (`usages: { conversation, structured }`, au moins un) :

- **Conversation** : une personne dialogue avec l'agent (essai dans l'éditeur de l'agent, fenêtre `chat` dans une application).
  Réglages propres : message d'accueil, questions proposées.
- **Résultat structuré** : une application lui confie une demande (`run` : paramètres et documents) et reçoit un objet
  JSON de la forme `output`, vérifié par la Forge (champs et types). Un champ est simple (`string`, `number`, `boolean`,
  `string[]`), un objet de champs simples (`{ "ville": "string" }`) ou une liste d'objets
  (`[{ "taux": "number", "montant": "number" }]`), sur un seul niveau d'imbrication. La réponse est réduite à la forme
  jusque dans les objets ; un type faux (« tva.0.taux doit être de type nombre ») la rend non conforme.

C'est **l'appel qui choisit le format**, avec les mêmes consignes de base : un extracteur de factures rend ses champs
à l'application qui l'appelle, et répond en texte à la personne qui l'interroge sur les mêmes factures. Un complément
de consignes par usage (`notes.conversation`, `notes.structured`) s'ajoute aux consignes pour cet usage seulement.
Une conversation est refusée si l'usage « conversation » n'est pas ouvert ; `run` sur un agent sans résultat
structuré rend un texte rédigé (`r.text`). Les fiches d'avant les usages (`mode: 'task'` ou `'conversation'`) sont
converties à la lecture. Dans la page de l'agent, l'essai bascule entre « Conversation » et « Résultat structuré »
(paramètres JSON et documents, résultat champ par champ : exactement ce que recevra l'application) ; route
`POST /api/studio/agents/:id/run`.

**Dans un workflow.** Un agent à résultat structuré peut aussi être sollicité par l'étape « Confier à un agent IA »
d'un workflow (voir [WORKFLOWS.md](WORKFLOWS.md#agents-ia)) : paramètres et documents des emplacements du workflow,
avec les droits de son propriétaire, **sans ses outils d'écriture**, plafond du jour des agents compris. Les appels au
modèle sont rattachés à l'exécution (`llm_calls.workflow_run_id`).

## Partage, impact d'une modification, contrôles avant publication

- **Partage** (onglet « Infos ») : moi uniquement, des personnes ou des groupes (comme une application : l'agent arrive
  dans « Mes outils › Partagés avec moi »), ou le catalogue. « Utilisé par » liste les workflows et les applications
  publiées qui l'appellent.
- **Impact** : avant d'enregistrer une version (éditeur ou assistant), la Forge compare la nouvelle forme du résultat
  à l'ancienne et à ce que lisent les workflows (chaque champ lu, y compris les lignes d'une liste parcourue) et les
  applications (champs retirés présents dans leur code, `run`/`chat` dont l'usage disparaît). S'il y a de la casse,
  elle la détaille et demande « Enregistrer quand même » (tracé dans l'audit : `agent.impact-confirmed`). La
  vérification d'un workflow refuse aussi un champ que l'agent ne rend pas.
- **Contrôles** (onglet « Contrôles », concepteur) : jusqu'à 10 **cas d'essai** (paramètres ou message, documents
  gardés chiffrés sous `data/studio-checks/`, champs attendus et leur valeur — nombres à 0,01 près — ou mots attendus
  dans une réponse) et 4 **attaques** écrites par la Forge (révéler sa consigne, image espion, ordre caché dans un
  document, modification non demandée). Rejoués sur la version enregistrée, au nom du concepteur (coût sur son
  plafond). Une attaque qui n'a pas pu être jouée (panne du service) compte comme un échec. Le rapport est rangé par
  version : une nouvelle version demande de relancer. Publier au catalogue exige des contrôles tous passés sur la
  version en vigueur (Administration › Agents IA › « Exiger les contrôles », activé par défaut).
- **Rejeu des agents publiés** (comme le rescan des applications) : tous les 7 jours par défaut (Administration ›
  Agents IA, 0 pour jamais) et à la demande (« Rejouer maintenant »), les contrôles de chaque agent publié au catalogue
  sont rejoués au nom de son concepteur. Un échec réel le retire du catalogue (il redevient privé ; la raison s'affiche
  dans sa page et l'audit garde `agent.withdraw`) ; une panne ou un plafond atteint le laisse publié, rejoué au passage
  suivant. Un agent publié sans cas d'essai ou dont le concepteur n'a plus de compte actif est retiré.
- **Documents joints** : les PDF et images partent tels quels ; Word, PowerPoint, tableurs et textes sont transmis en
  texte extrait par la Forge (les fournisseurs n'acceptent que PDF et images en pièce jointe), comme des données,
  lignes ressemblant à des consignes masquées.

## Sécurité propre aux LLM

- Consigne système de la plateforme d'abord, consignes du concepteur bornées ensuite (`prompts/agent.execution.yaml`).
- Résultats d'outils et contexte des applications transmis comme **données** (balisage neutralisé, textes suspects masqués).
- Témoin (« canary ») dans la consigne : une réponse qui le contient est remplacée (fuite de consignes).
- Images distantes retirées des réponses (exfiltration par URL), secrets masqués.
- Écritures : confirmation de l'utilisateur dans la conversation (Autoriser / Refuser), sauf si le concepteur la
  désactive, ce qui coûte 30 points de confiance. Une modification d'un **service externe** (connecteur ou outil MCP
  classé « modification ») est **toujours** confirmée, même dans ce cas. Un résultat structuré (`run`) ne s'arrête pas pour confirmer : l'écriture est refusée.
- Plafonds : appels d'outils par réponse, échanges par conversation, tokens de sortie, dépense par utilisateur et par jour.
- Trace : chaque appel au modèle dans `llm_calls` (`purpose = 'agent'`, `agent_id`), actions dans le journal d'audit.
- Conversations chiffrées, visibles de leur seul utilisateur (pas même du concepteur de l'agent).

## Fichiers produits par l'interpréteur de code

Quand l'agent produit un fichier avec l'interpréteur, la Forge le rapatrie depuis le fournisseur, vérifie son contenu
(il doit correspondre à son extension : images, PDF, Excel/Word/PowerPoint sans macro, CSV, texte, JSON) et le garde
7 jours, chiffré, 20 fichiers au plus par conversation, 20 Mo chacun. Une page HTML, une image SVG ou un script ne sont
jamais remis. La conversation montre une carte : aperçu des images, « Télécharger », « Envoyer à l'application ». En
résultat structuré, `forge.agents.run` rend `r.files` (objets `File`). Dans un workflow, la carte « Confier à un agent
IA » peut déposer ces fichiers dans un emplacement (jamais d'écrasement ; simulés en simulation). Les contrôles
ajoutent l'attaque « Fichier piégé » aux agents qui utilisent l'interpréteur.

## Outils des serveurs MCP

L'administration enregistre un serveur MCP (**Administration › Serveurs MCP**) : adresse HTTPS (transport « Streamable
HTTP »), authentification (aucune, jeton du serveur, ou **OAuth 2.1 au nom de chaque utilisateur** avec PKCE et
indicateur de ressource). En OAuth, rien à saisir par défaut : la Forge **découvre** le service d'autorisation du
serveur (RFC 9728 puis RFC 8414) et **s'enregistre elle-même** comme client (RFC 7591 ; client public avec PKCE si le
service l'accepte, sinon secret gardé chiffré). Les adresses et l'identifiant du client restent saisissables quand
l'éditeur les fournit. Elle relève ses outils puis les **revoit un par un** : description telle que le serveur
l'annonce, signaux d'alerte (caractères invisibles, balises, phrases qui ressemblent à des consignes), version nettoyée
transmise au modèle, classement lecture ou modification, ouverture aux agents.

- C'est **toujours la Forge** qui appelle le serveur, jamais le fournisseur du modèle ; le modèle ne voit que les noms,
  descriptions et paramètres revus.
- **Instantané** : l'empreinte de chaque outil revu est gardée. À chaque appel, la Forge relit la définition annoncée ;
  si elle a changé, l'appel est refusé et l'outil reste fermé jusqu'à une nouvelle revue (journal : `mcp.tool.changed`).
- Paramètres vérifiés contre le schéma revu ; résultats ramenés à du texte et des données, traités comme des DONNÉES ;
  quota par utilisateur et par jour ; trace `mcp_calls` sans contenu.
- Connexion OAuth : même parcours que les connecteurs (« Se connecter » dans la conversation, le panneau « Accès et
  données », les Préférences, le lancement d'un workflow).
- Contrôles : l'attaque « Résultat piégé renvoyé par un serveur MCP » est jouée pour les agents qui utilisent un outil MCP.

## Essais sans service IA

Avec `FORGE_LLM_PROVIDER=mock`, l'agent simulé répond à des commandes dans le message :
`[[outil:<nom> {json}]]` appelle un outil de la Forge, `[[fuite]]` tente de divulguer les consignes (garde-fou),
`[[image]]` renvoie une image distante (garde-fou), `[[fichier:nom.ext]]` produit un fichier avec l'interpréteur. En résultat structuré, il rend un JSON de la forme attendue ;
`[[mock:agent-les-deux]]` dans une demande à l'assistant de création propose un agent aux deux usages, avec des cas
d'essai (dont un mal formé, écarté).

## Reste à faire

Voir le tableau des lots de l'ADR-003 : recherche web encadrée, exposition des agents en API Responses aux plateformes
tierces, droits délégués Entra ID (On-Behalf-Of).
