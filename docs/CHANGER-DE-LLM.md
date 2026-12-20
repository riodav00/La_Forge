# Changer de fournisseur LLM

Le reste de l'application ne connaît que l'interface `LlmProvider` (`server/src/llm/types.ts`).
Le choix se fait **uniquement par configuration** dans `config/llm.yaml` :

```yaml
provider: openai-compatible     # gemini | openai-compatible | mock
providers:
  openai-compatible:
    type: openai-compatible
    model: mistral-large-latest
    endpoint: https://api.mistral.ai/v1
    apiKeyEnv: MISTRAL_API_KEY
```

- La clé est lue dans la variable d'environnement désignée par `apiKeyEnv` (fichier `.env`). Elle reste côté serveur et
  n'est jamais envoyée au navigateur. Pour Gemini, elle passe dans un en-tête, jamais dans l'URL.
- `openai-compatible` couvre OpenAI, Azure OpenAI (endpoint de déploiement), Mistral, vLLM, Ollama
  (`http://localhost:11434/v1`, sans `apiKeyEnv`)…
- `reviewProvider` permet d'utiliser un autre fournisseur pour la relecture.
- Surcharge ponctuelle sans modifier le fichier : variable d'environnement `FORGE_LLM_PROVIDER=mock`.
- Redémarrer le serveur. Le fournisseur actif est affiché au démarrage et dans le tableau de bord.

## Ajouter un type de fournisseur

Implémenter `LlmProvider.generate(req)` (prompt système, messages, demande de JSON, température), puis l'enregistrer
dans `server/src/llm/gateway.ts` (`factories`) ou via `registerProviderType('mon-type', factory)`. Journalisation et
nouvelle tentative en cas d'erreur transitoire sont assurées par la passerelle.

Les prompts sont neutres vis-à-vis du fournisseur. Un changement de modèle peut toutefois modifier le taux de
conformité du premier coup : suivez-le dans le tableau de bord (« Conformes du premier coup », taux d'échec par règle).

## Proxy LiteLLM (clé virtuelle par utilisateur)

Sans toucher aux fichiers, depuis la console :

1. **Administration › Service IA** : saisir l'URL du proxy (ex. `https://litellm.exemple.fr`, sans `/v1`), et éventuellement un
   modèle de dernier recours. « Tester la connexion » liste les modèles autorisés pour la clé de l'administrateur connecté.
2. **Administration › Utilisateurs** : colonne « Clé LiteLLM », renseigner la clé virtuelle (`sk-…`) de chaque personne.
   Les clés sont chiffrées en base (AES-256-GCM, clé dérivée de `FORGE_SECRET`) et ne sont jamais renvoyées au navigateur.
   Changer `FORGE_SECRET` rend les clés illisibles : elles apparaissent alors « à ressaisir ».
3. **Administration › Service IA › Modèles et usages** : la Forge choisit le modèle de chaque demande selon le travail à
   faire (voir ci-dessous). « Contrôler les clés » vérifie que chaque clé ouvre les modèles cochés.

### Modèles et usages

L'utilisateur ne choisit plus son modèle : chaque appel à l'IA appartient à un usage (`PURPOSE_USE` dans
`server/src/llm/routing.ts`). Aucun modèle n'est écrit dans le code : la liste vient de la **clé de la Forge** (la clé de
la plateforme, carte « Outils similaires »), relue à chaque ouverture de la page ou par « Relire les modèles de la clé ».

Le tableau croise ces modèles avec les usages et les capacités, à cocher :

| Usage | Appels |
| --- | --- |
| Tâches légères | Réponses aux questions sur une application, documentation et fiches des applications et des agents |
| Analyse | assistant de conception, analyse d'une demande d'outil ou de workflow, scénario, conception d'un agent, import |
| Fabrication | code des outils (génération, réparation), plans de workflow, connecteurs |
| Relecture | relecture du code, juge des cas de test des agents |
| Agents | conversations avec les agents IA, cartes « agent » des workflows |
| Agents à fichiers | (déduit) agents avec l'interpréteur : modèles cochés « Agents » et « Interpréteur de code » |

Capacités : « PDF, images », « Interpréteur de code », « Internet ». LiteLLM publie les deux premières et la recherche web
(`/v1/model/info`, indiqué « publié » sous la case) mais pas l'interpréteur : l'administration le coche. Un modèle qui
refuse l'interpréteur à l'appel (« Unsupported tool type: code_interpreter ») le perd automatiquement (« refusé »).

- **Ordre** : pour un usage, la Forge prend le modèle coché de plus petit ordre ouvert à la clé de l'utilisateur
  (`/v1/models` du proxy, relu toutes les 10 min), puis le suivant, puis le « modèle de dernier recours » ; si aucun n'est
  ouvert, la demande est refusée avec un message qui nomme les modèles et l'usage.
- **Catalogue vide** : tant que rien n'est coché, toutes les demandes passent par le modèle de dernier recours.
- **Modèle retiré de la clé de la Forge** : la ligne reste, marquée « indisponible », et un avertissement indique les
  usages qu'il servait ; il n'est plus choisi (ni comme modèle imposé d'un agent) jusqu'à ce qu'on le retire du tableau
  (« Retirer ») ou qu'on le rouvre dans LiteLLM. Un usage resté sans modèle est aussi signalé.
- **Agents** : un agent avec l'interpréteur prend un modèle « Agents à fichiers » ; les autres, un modèle « Agents ». Le
  concepteur peut imposer un modèle dans la fiche (onglet Réglages) : il passe devant s'il est sur la clé de la Forge et
  ouvert à celle de l'utilisateur. Le score de confiance porte sur le modèle que la Forge donnera à l'agent.
- **Contrôle des clés** : tableau utilisateurs × usages, avec le modèle retenu ou « aucun », et les modèles cochés qui
  manquent à chaque clé (à ajouter dans LiteLLM).
- **Usages par modèle** : la carte suivante résume les appels de toute la plateforme par usage puis par modèle, sur 7, 30,
  90 jours ou depuis le début (nombre, échecs, durée moyenne et 90e centile, tokens, coût total et par appel), avec les
  modèles cochés : de quoi juger le réglage et l'ordre. Source : `llm_calls` (`modelUsage`, `server/src/usage/usage.ts`).
- **Essais** : l'option « laisser chaque utilisateur imposer son modèle » rouvre le choix dans les Préférences ; ce modèle
  passe alors devant ceux de la Forge pour toutes ses demandes.
- Sans proxy LiteLLM, ces réglages sont ignorés : le fournisseur de `config/llm.yaml` sert (et `reviewProvider` pour la
  relecture).

Tant que l'URL du proxy est vide, c'est le fournisseur de `config/llm.yaml` qui est utilisé (fonctionnement d'origine, tests).
Dès qu'elle est renseignée, toutes les demandes passent par LiteLLM, avec la clé de la personne et le modèle choisi pour l'usage :
la consommation est ainsi suivie par clé dans LiteLLM. Le fournisseur et le modèle restent tracés pour chaque version d'outil.
