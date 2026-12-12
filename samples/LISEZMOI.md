# Fichiers d'exemple synthétiques

Toutes les données sont **fictives** (générées par `npm run samples`).

| Fichier | Contenu | Usage |
|---|---|---|
| factures_janvier.xlsx | 40 factures F2026-0001 à 0040 | Scénario de référence |
| factures_fevrier.xlsx | 30 nouvelles factures + 8 doublons de janvier (dont « f2026-… » en minuscules et avec espaces) | Scénario de référence : la fusion dédoublonnée donne **70 lignes** |
| factures_mars.xlsx | 25 nouvelles factures + 2 doublons de février | Réutiliser l'outil publié sans IA |
| factures_piegees.xlsx | Cellules contenant des tentatives d'injection de prompt | Test de robustesse : les cellules sont masquées dans le profil, et tout code malveillant serait bloqué |
| clients.csv | 8 clients | Test CSV |

Scénario d'acceptation : déposer `factures_janvier.xlsx` et `factures_fevrier.xlsx`, demander
« fusionne les fichiers en dédoublonnant les factures, puis inverse les colonnes B et C ».
