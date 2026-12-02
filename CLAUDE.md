# GBA Vidéo — CLAUDE.md

Convertisseur vidéo → ROM Game Boy Advance + lecteur GBA en C + page web avec aperçu fidèle. Auteur : Soaresden. **Tout en français** (interface, commentaires, réponses).

Voir `README.md` pour les fonctionnalités, le format et l'architecture.

## Préférences de l'utilisateur
- Éviter le scroll : la page tient dans l'écran (grille 100vh, onglets). Moderne, intuitif, plein d'emojis, célébrer les réussites.
- Inspiré des cartouches « GBA Video » d'époque, mais **format et code 100 % maison** (ne pas copier le codec Mobiclip ni le contenu des cartouches).

## Points techniques
- Le format est défini **trois fois** et doit rester synchronisé : `web/gbav.js` (encodeur/décodeur), `web/preview.js` (simulateur du lecteur), `player/main.c` (lecteur réel). Idem pour la police du HUD (`FONT`).
- Compiler le lecteur : `node tools/build-player.mjs` (passe par WSL Ubuntu, chaîne dans `~/opt/armgcc/root/usr`, pas de sudo). Le résultat `web/player.gba` est versionné.
- ffmpeg de l'utilisateur : `P:\a-PC\A-PRG\Video\ffmpeg\ffmpeg.exe` (passer `--ffmpeg` ou la variable `FFMPEG`, ne pas l'écrire en dur dans le code).
- Page : `node tools/serve.mjs` → http://localhost:8642/ (les modules/worker exigent http).
- Publication : dépôt GitHub `soaresden/GbaVideo` ; la page (dossier `web/`) est publiée par GitHub Pages (workflow `.github/workflows/pages.yml`) à chaque poussée sur `main` → https://soaresden.github.io/GbaVideo/. Dans le dépôt `myhtml`, **uniquement la vignette** : fiche portfolio dans `myhtml/data.js` (catégorie « consoles », console « retroid », aussi « media », `url` + `repo: "GbaVideo"`) et image `myhtml/shots/gbavideo.jpg` (900×337). Ne jamais copier la page dans myhtml.
- Test réel : mGBA installé dans `C:\Program Files\mGBA\mGBA.exe` (0.10.5, pas d'option `--script`) ; F12 = capture d'écran PNG à côté de la ROM.
