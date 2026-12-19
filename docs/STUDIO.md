# Studio d'agents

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
| API | `server/src/studio/routes.ts` |
| Interface | `web/src/pages/StudioPage.tsx`, `web/src/agentChat.tsx`, onglet d'administration « Studio » |

## Ouvrir le Studio

Fermé par défaut. Administration › Studio › « Studio ouvert aux utilisateurs » (ou `studio.enabled: true` dans
`config/app.yaml`). La carte « Créer un agent IA » apparaît alors dans « Créer un outil », le filtre « Agents IA »
dans « Mes outils » (où les agents sont rangés avec les applications et les workflows : provenance, archivés,
recherche), et l'accès « Agents IA du Studio » devient utilisable par le skill `html-app` (Administration › Accès des
outils). Il n'y a plus d'entrée « Studio » dans le menu : `/studio` mène à « Mes outils » filtré sur les agents.

## Créer et essayer un agent

1. « Créer un outil » › carte « Créer un agent IA » (ou « Aide-moi à choisir ») : même déroulé que pour les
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
   - **Validation** : vous lisez la proposition (usages, accès, résultat rendu, consignes, score) ; « C'est bien ça »
     ou vous demandez un changement.
   - **Création** et **Sécurité** : la Forge revérifie la fiche sans IA (accès ouverts, écritures confirmées, droits
     sur les services et espaces, aucun mot de passe ni clé dans les consignes, score de confiance), puis crée l'agent.
     Étape à part entière : les contrôles et le détail du score de confiance s'affichent, puis « Essayer l'agent ».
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
   les lit), volet à droite à onglets :
   - Assistant : « Modifier en discutant » (la conversation de conception) ;
   - Réglages : Vue d'ensemble (nom, usages, et pour chacun ses réglages : accueil et questions proposées en
     conversation, forme du résultat en résultat structuré, complément de consignes), Consignes,
     Données et outils (capacités du modèle, connecteurs ouverts aux agents, espaces de stockage de vos
     applications), Garde-fous (confirmation des écritures, plafonds, modèle) ; « Enregistrer » apparaît dans la barre ;
   - Confiance : le détail du score, chaque facteur expliquant comment l'améliorer ;
   - Documentation, Versions, Infos (partage, intégration dans une application, archivage, suppression).
4. Le score de confiance se recalcule à chaque modification (pastille de la barre et onglet « Confiance »).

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

- **Conversation** : une personne dialogue avec l'agent (essai du Studio, fenêtre `chat` dans une application).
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

## Sécurité propre aux LLM

- Consigne système de la plateforme d'abord, consignes du concepteur bornées ensuite (`prompts/agent.execution.yaml`).
- Résultats d'outils et contexte des applications transmis comme **données** (balisage neutralisé, textes suspects masqués).
- Témoin (« canary ») dans la consigne : une réponse qui le contient est remplacée (fuite de consignes).
- Images distantes retirées des réponses (exfiltration par URL), secrets masqués.
- Écritures : confirmation de l'utilisateur dans la conversation (Autoriser / Refuser), sauf si le concepteur la
  désactive, ce qui coûte 30 points de confiance. Un résultat structuré (`run`) ne s'arrête pas pour confirmer : l'écriture est refusée.
- Plafonds : appels d'outils par réponse, échanges par conversation, tokens de sortie, dépense par utilisateur et par jour.
- Trace : chaque appel au modèle dans `llm_calls` (`purpose = 'agent'`, `agent_id`), actions dans le journal d'audit.
- Conversations chiffrées, visibles de leur seul utilisateur (pas même du concepteur de l'agent).

## Essais sans service IA

Avec `FORGE_LLM_PROVIDER=mock`, l'agent simulé répond à des commandes dans le message :
`[[outil:<nom> {json}]]` appelle un outil de la Forge, `[[fuite]]` tente de divulguer les consignes (garde-fou),
`[[image]]` renvoie une image distante (garde-fou). En résultat structuré, il rend un JSON de la forme attendue ;
`[[mock:agent-les-deux]]` dans une demande à l'assistant de création propose un agent aux deux usages.

## Reste à faire

Voir le tableau des lots de l'ADR-003 : partage par groupes dans l'interface, exposition des agents en API Responses aux
plateformes tierces, connecteurs MCP.
