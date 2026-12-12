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
   modèle par défaut. « Tester la connexion » liste les modèles autorisés pour la clé de l'administrateur connecté.
2. **Administration › Utilisateurs** : colonne « Clé LiteLLM », renseigner la clé virtuelle (`sk-…`) de chaque personne.
   Les clés sont chiffrées en base (AES-256-GCM, clé dérivée de `FORGE_SECRET`) et ne sont jamais renvoyées au navigateur.
   Changer `FORGE_SECRET` rend les clés illisibles : elles apparaissent alors « à ressaisir ».
3. Chaque utilisateur ouvre **⚙ Préférences** (son nom en haut à droite) et choisit son modèle parmi ceux que sa clé autorise
   (`GET /v1/models` du proxy). Sans choix, le modèle par défaut de l'administrateur s'applique.

Tant que l'URL du proxy est vide, c'est le fournisseur de `config/llm.yaml` qui est utilisé (fonctionnement d'origine, tests).
Dès qu'elle est renseignée, toutes les demandes passent par LiteLLM, avec la clé et le modèle de la personne qui crée l'outil :
la consommation est ainsi suivie par clé dans LiteLLM. Le fournisseur et le modèle restent tracés pour chaque version d'outil.
