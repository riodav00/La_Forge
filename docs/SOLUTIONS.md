# Assistant de conception et solutions

Décisions et raisons : [ADR-004](ADR-004-SOLUTIONS.md). Ce document décrit ce qui est en place.

## Assistant de conception

« Créer un outil » › carte **Assistant de conception** (adresse `/nouveau/aide`). Il remplace « Aide-moi à choisir ».
Noms gardés dans le code et l'API : `triage` (table `triage_sessions`, routes `/api/triage`, prompt `prompts/triage.yaml`).

| Élément | Où |
| --- | --- |
| Conversation, vérification des scénarios, lancement | `server/src/pipeline/triage.ts` |
| Consigne | `prompts/triage.yaml` |
| Page | `web/src/pages/TriagePage.tsx` |
| Seuil de confiance | `config/app.yaml` › `conception.minConfidence` (60 par défaut) |

### Déroulé

1. **Comprendre.** L'utilisateur décrit son besoin et peut joindre des fichiers d'exemple. L'IA tient le **cahier du
   besoin** en 8 sections : qui l'utilise, ce qui déclenche, données de départ, règles de gestion, résultats attendus,
   volumes et fréquence, cas particuliers, qui voit quoi. Chaque section est *claire*, *hypothèse* ou *à préciser*. Le
   cahier s'affiche à côté de la conversation (au-dessus sur un écran étroit).
2. **Questions.** Tant que le besoin n'est pas clair, l'IA pose des séries de 1 à 3 questions à choix (même
   présentation que pour les applications et les workflows). Il n'y a pas de limite fixe de séries ; un garde-fou de
   6 séries oblige ensuite l'IA à proposer avec des hypothèses.
3. **Ce qui existe.** À chaque tour, la Forge cherche les outils proches du besoin que l'utilisateur peut ouvrir :
   applications (recherche des outils similaires), agents IA (recherche des agents similaires), et ses propres
   workflows (mots). Ils sont donnés à l'IA comme DONNÉES, avec ce que l'utilisateur peut en faire : les siens
   s'adaptent par une nouvelle version, ceux du catalogue par une copie, ceux qui lui sont partagés nommément
   s'utilisent tels quels.
4. **Test de nécessité de l'IA.** L'IA vérifie, par des questions factuelles et sur les fichiers joints, si l'IA est
   nécessaire à l'usage (texte libre, documents aux mises en page différentes, jugement qui ne se ramène pas à des
   règles). Le résultat est affiché : « L'IA est-elle nécessaire à l'usage ? », avec les vérifications.
5. **Scénarios.** L'IA propose 2 ou 3 scénarios, dont toujours au moins un sans solution. Chacun : composants (créer,
   adapter, réutiliser), échanges entre eux, indice de confiance (0 à 100), ce qu'il couvre et ce qu'il ne couvre pas,
   raison de l'agent IA s'il y en a un, demande de création.

### Ce que la Forge vérifie, sans IA

- **Niveau de sobriété** calculé d'après les composants (`scenarioLevel`), jamais d'après ce que l'IA en dit :

  | Niveau | Scénario |
  | --- | --- |
  | 1 | Rien à créer : un outil existant, réutilisé tel quel |
  | 2 | Adapter un outil existant |
  | 3 | Un seul outil à créer, sans IA |
  | 4 | Un outil à créer qui réutilise un agent ou un workflow existant |
  | 5 | Un nouvel agent IA seul |
  | 6 | Une solution : une application et un workflow ensemble, ou deux composants à créer ensemble (par exemple un workflow et le nouvel agent qu'il sollicite) |

- **Agents écartés** quand le test conclut que l'IA n'est pas nécessaire, même si l'utilisateur en demande un.
- **Existant** : un composant à réutiliser ou adapter doit faire partie de la liste donnée à l'IA (liste fermée), avec
  les droits voulus ; un outil partagé nommément ne s'adapte pas, un workflow d'un autre non plus.
- **Types ouverts** : pas de workflow ni d'agent quand l'administration les a fermés.
- Les scénarios écartés sont listés (« Écartés par la Forge ») avec la raison.
- **Choix** (`markChoosable`) : un scénario **répond au besoin** si son indice atteint le seuil (à défaut, le meilleur
  indice) ; parmi eux, seuls **les plus sobres** (plus petit niveau) se lancent directement. Les autres affichent
  « Justifier ce choix ».

### Justification

Pour un scénario plus lourd, l'utilisateur écrit pourquoi les plus simples ne conviennent pas (15 caractères au
moins). L'IA traite la justification comme une **information sur le besoin** : elle met à jour le cahier, vérifie ce qui
peut l'être, puis revoit les indices de confiance. Si le fait apporté montre qu'un scénario sobre ne couvre plus le
besoin, son indice baisse et le scénario plus lourd devient choisissable par la règle ci-dessus ; sinon la proposition
reste et l'IA explique pourquoi. La revue s'affiche en tête de la proposition ; la justification est gardée dans
l'échange et l'audit (`triage.justification`).

### Lancement

- **Rien à créer** : l'outil existant s'ouvre.
- **Un composant** : la création part comme avant, avec la demande du scénario (complétée des composants réutilisés)
  et les fichiers acceptés par ce type. Adapter une application : nouvelle version si elle est à l'utilisateur, copie
  si elle vient du catalogue ; adapter un workflow ou un agent à soi : la demande part dans sa conversation.
- **Une solution** : voir ci-dessous.

Les appels sont journalisés (`purpose = triage`) et passent par l'usage « Analyse des demandes » (choix du modèle).
Échanges et fichiers sont purgés après 24 h. Audit : `triage.create`, `triage.questions`, `triage.proposal`,
`triage.justification`, `triage.create-from`.

## Lancer un workflow depuis une application

Une application lance un workflow de son concepteur avec `forge.workflow('id').run(valeurs)` (SDK 9). L'exécution
tourne avec les droits de l'utilisateur. La Forge affiche le suivi, puis prévient l'utilisateur à la fin d'un
traitement long. Détails : [CAPACITES.md](CAPACITES.md#workflows-lancés-par-lapplication-sdk-9-adr-004).
