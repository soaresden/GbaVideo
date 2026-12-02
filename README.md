# 📼 GBA Vidéo

Transforme n'importe quelle vidéo en **cartouche Game Boy Advance** jouable (émulateur, Batocera, linker sur vraie console), dans l'esprit des cartouches « GBA Video » d'époque — mais avec notre propre format, notre propre lecteur et une page web qui montre **le rendu exact avant d'exporter**.

👉 **En ligne : <https://soaresden.github.io/GbaVideo/>**

## ✨ Fonctionnalités

- 🎞️ **Page web** : glisse un MP4/WebM/MOV, règle l'image et le son, ⚡ aperçu de 10 s, 🎬 conversion complète, 💾 téléchargement du `.gba`.
- ⚡ **Conversion rapide** : les images d'un MP4 sont décodées directement (bien plus vite que le temps réel, sans image sautée) et encodées en parallèle sur plusieurs cœurs — 10 min de vidéo 720p en ≈ 35 s.
- 🎮 **Aperçu fidèle** : la page simule le lecteur GBA (même décodeur, même HUD, mêmes commandes) dans une console cliquable.
- 💾 **Jauge de cartouche en direct**, dès que la vidéo est chargée : image / son / lecteur / place libre sur 32 Mo, mise à jour à chaque réglage. Le son est calculé exactement ; l'image est estimée en encodant 6 extraits de 10 images répartis dans la vidéo (écart mesuré : 0 à 6 %, compensé par une marge).
- 🪄 **Optimiser pour la cartouche** : cherche les plus beaux réglages qui remplissent au mieux 32 Mo — monte la qualité, la taille d'image, la fluidité et le son s'il reste de la place, les baisse juste ce qu'il faut sinon ; découpe si même le minimum ne tient pas.
- ✂️ **Découpage** en plusieurs cartouches de même durée (une ROM par partie, titre « · 1/3 »), quand même les réglages minimum ne suffisent pas ou qu'on préfère garder la qualité.
- 🕹️ **Lecteur GBA** :
  - `A` / `Start` : ▶️ lecture / ⏸️ pause
  - `◀` `▶` : ±10 s — **maintenu** : le curseur glisse dans la barre, on relâche pour sauter
  - `L` / `R` : ±1 min
  - `▲` `▼` : volume (0 à 8)
  - `Select` : HUD toujours visible · `B` : masquer le HUD
  - HUD : titre (avec accents), temps écoulé / total, barre de progression, icônes ; zone assombrie derrière le texte.

## 🚀 Utilisation

### Page web
```
node tools/serve.mjs
```
puis ouvrir <http://localhost:8642/>. Tout se passe dans le navigateur : rien n'est envoyé nulle part.

### Ligne de commande (plus rapide pour les longues vidéos)
```
node tools/convert.mjs video.mp4 -o video.gba --ffmpeg "chemin\vers\ffmpeg.exe"
```
Options : `--width 120|160`, `--fps 10|12|15|20|30`, `--quality 1..10`, `--audio 0|176|224|304`, `--key 3`, `--mode fit|fill`, `--title "…"`, `--start s --duration s`. La variable d'environnement `FFMPEG` remplace `--ffmpeg`.

## 📏 Ordres de grandeur

| Réglages | Débit | Sur 32 Mo |
|---|---|---|
| 120 px ×2, 15 i/s, son 13 kHz, qualité 5 | ≈ 14 Ko/s | ≈ 40 min |
| 160 px ×1,5, 15 i/s, son 13 kHz, qualité 5 | ≈ 18 Ko/s | ≈ 30 min |

Le son ADPCM 4 bits pèse à lui seul ≈ 6,5 Ko/s à 13 kHz.

## 🧱 Architecture

```
web/            page + module partagé
  gbav.js         format, encodeur (quantification vectorielle), décodeur, ADPCM, ROM
  preview.js      simulateur du lecteur GBA (copie fidèle de player/main.c)
  worker.js       encodage en arrière-plan
  app.js          interface, conversion répartie sur plusieurs workers (un GOP de ≈ 3 s chacun)
  mp4.js          lecture des tables d'un MP4 (où est chaque paquet d'image et de son)
  video.js        images : décodeur WebCodecs, sans attendre le temps réel (repli : lecture <video>)
  audio.js        son : décodeur WebCodecs, rééchantillonné au fil de l'eau (repli WebAudio)
  player.gba      lecteur compilé (produit par tools/build-player.mjs)
player/         lecteur GBA en C (sans bibliothèque)
  main.c          décodage, son DMA, HUD en sprites, navigation
  crt0.s gba.ld   démarrage et carte mémoire
tools/
  convert.mjs     conversion en ligne de commande (ffmpeg)
  build-player.mjs compilation via WSL + gbafix
  serve.mjs       serveur local de la page
```

### Format vidéo

- Mode 5 de la GBA (bitmap 16 bits, double page) agrandi par le fond affine BG2.
- Image découpée en blocs 4×4, chacun : ⏭️ **repris** de l'image précédente, 🟦 **V1** (un motif 2×2 agrandi), 🧩 **V4** (quatre motifs 2×2) ou 🎨 **uni**. Les dictionnaires de 256 motifs sont appris (k-moyennes) à chaque image clé.
- Image clé toutes les ~3 s (sans référence à la précédente) : c'est ce qui permet de sauter n'importe où.
- Son : ADPCM IMA 4 bits, rejoué par DMA au rythme exact de l'écran (224 échantillons par VBlank à 13 379 Hz) ; l'état du décodeur est mémorisé à chaque image clé.
- Le conteneur `GBAV` est simplement ajouté après le lecteur, aligné sur 256 octets ; le lecteur le cherche au démarrage. Détails dans `web/gbav.js` (en-tête de 64 octets).

### Compiler le lecteur

Chaîne `arm-none-eabi-gcc` (Ubuntu : paquets `gcc-arm-none-eabi` + `binutils-arm-none-eabi`, extraits sans droits admin dans `~/opt/armgcc` via `apt-get download` + `dpkg -x`). Sous Windows, le script passe par WSL :
```
node tools/build-player.mjs
```
Toute modification du format doit être faite à la fois dans `web/gbav.js`, `web/preview.js` et `player/main.c`.

### Tester

- `mGBA` lit directement les `.gba` produits.
- La page accepte aussi une `.gba` déjà faite pour la revoir dans le simulateur.
