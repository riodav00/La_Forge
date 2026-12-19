# Studio d'agents

Décisions et raisons : [ADR-003](ADR-003-STUDIO.md). Ce document décrit ce qui est en place et comment l'essayer.

## Principe

Un **agent** est un assistant IA décrit par une **fiche** (données JSON, jamais du code) : consignes, mode, outils,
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
| API | `server/src/studio/routes.ts` |
| Interface | `web/src/pages/StudioPage.tsx`, `web/src/agentChat.tsx`, onglet d'administration « Studio » |

## Ouvrir le Studio

Fermé par défaut. Administration › Studio › « Studio ouvert aux utilisateurs » (ou `studio.enabled: true` dans
`config/app.yaml`). L'entrée « Studio » apparaît alors dans le menu, et l'accès « Agents IA du Studio » devient
utilisable par le skill `html-app` (Administration › Accès des outils).

## Créer et essayer un agent

1. Studio › « Nouvel agent » ou « À partir d'un exemple ».
2. Onglets : Vue d'ensemble (nom, mode, accueil, questions proposées, forme du résultat d'une tâche), Consignes,
   Données et outils (capacités du modèle, connecteurs ouverts aux agents, espaces de stockage de vos applications),
   Garde-fous (confirmation des écritures, plafonds, modèle), Partage et versions.
3. Le score de confiance se recalcule à chaque modification ; chaque facteur explique comment l'améliorer.
4. Volet d'essai à droite : une conversation réelle avec la version enregistrée.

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

// Tâche : paramètres → résultat structuré (forme fixée par la fiche).
const r = await forge.agent('<identifiant>').run({ texte: '…' });   // r.text, r.data
```

Contrôles à la publication : l'agent doit être déclaré, exister et ne pas être archivé (`caps.declared`) ; une
application qui déclare un agent ne peut pas écrire dans un espace commun modifiable par tous (`agent.capture` :
les conversations ne doivent pas être recopiées au vu des autres utilisateurs).

## Sécurité propre aux LLM

- Consigne système de la plateforme d'abord, consignes du concepteur bornées ensuite (`prompts/agent.execution.yaml`).
- Résultats d'outils et contexte des applications transmis comme **données** (balisage neutralisé, textes suspects masqués).
- Témoin (« canary ») dans la consigne : une réponse qui le contient est remplacée (fuite de consignes).
- Images distantes retirées des réponses (exfiltration par URL), secrets masqués.
- Écritures : confirmation de l'utilisateur dans la conversation (Autoriser / Refuser), sauf si le concepteur la
  désactive, ce qui coûte 30 points de confiance. Une tâche (`run`) ne s'arrête pas pour confirmer : l'écriture est refusée.
- Plafonds : appels d'outils par réponse, échanges par conversation, tokens de sortie, dépense par utilisateur et par jour.
- Trace : chaque appel au modèle dans `llm_calls` (`purpose = 'agent'`, `agent_id`), actions dans le journal d'audit.
- Conversations chiffrées, visibles de leur seul utilisateur (pas même du concepteur de l'agent).

## Essais sans service IA

Avec `FORGE_LLM_PROVIDER=mock`, l'agent simulé répond à des commandes dans le message :
`[[outil:<nom> {json}]]` appelle un outil de la Forge, `[[fuite]]` tente de divulguer les consignes (garde-fou),
`[[image]]` renvoie une image distante (garde-fou). En mode tâche, il rend un JSON de la forme attendue.

## Reste à faire

Voir le tableau des lots de l'ADR-003 : partage par groupes dans l'interface, exposition des agents en API Responses aux
plateformes tierces, connecteurs MCP, agents dans les workflows.
