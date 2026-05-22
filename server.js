import express from "express";
import cors from "cors";
import { execa } from "execa";
import { createWriteStream, existsSync, mkdirSync, unlinkSync, chmodSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";
import https from "https";
import http from "http";

const __dirname = dirname(fileURLToPath(import.meta.url));
const app = express();
const PORT = process.env.PORT || 3001;

app.use(cors());
app.use(express.json());

const TMP_DIR = join(__dirname, "tmp");
const BIN_DIR = join(__dirname, "bin");
if (!existsSync(TMP_DIR)) mkdirSync(TMP_DIR);
if (!existsSync(BIN_DIR)) mkdirSync(BIN_DIR);

// Détecte si on est sur Windows ou Linux
const IS_WIN = process.platform === "win32";
const YTDLP_PATH = IS_WIN ? "./yt-dlp.exe" : join(BIN_DIR, "yt-dlp");
const FFMPEG_PATH = IS_WIN ? "./ffmpeg.exe" : join(BIN_DIR, "ffmpeg");

// Télécharge un fichier (avec redirections)
function downloadFile(url, dest, onProgress) {
  return new Promise((resolve, reject) => {
    const file = createWriteStream(dest);
    const protocol = url.startsWith("https") ? https : http;

    const request = protocol.get(url, (response) => {
      if (response.statusCode === 301 || response.statusCode === 302) {
        file.close();
        return downloadFile(response.headers.location, dest, onProgress).then(resolve).catch(reject);
      }

      const total = parseInt(response.headers["content-length"] || "0", 10);
      let downloaded = 0;

      response.on("data", (chunk) => {
        downloaded += chunk.length;
        if (total && onProgress) onProgress(Math.round((downloaded / total) * 100));
      });

      response.pipe(file);
      file.on("finish", () => file.close(resolve));
    });

    request.on("error", (err) => { try { unlinkSync(dest); } catch {} reject(err); });
  });
}

// Installe yt-dlp et ffmpeg sur Linux (Railway)
async function setupBinaries() {
  if (IS_WIN) {
    console.log("✅ Windows détecté — utilisation des .exe locaux");
    return;
  }

  console.log("🐧 Linux détecté — vérification des binaires...");

  // yt-dlp
  if (!existsSync(YTDLP_PATH)) {
    console.log("📥 Téléchargement de yt-dlp...");
    await downloadFile(
      "https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp",
      YTDLP_PATH
    );
    chmodSync(YTDLP_PATH, 0o755);
    console.log("✅ yt-dlp installé");
  } else {
    console.log("✅ yt-dlp déjà présent");
  }

  // ffmpeg via apt (plus fiable que téléchargement binaire)
  if (!existsSync(FFMPEG_PATH)) {
    console.log("📥 Installation de ffmpeg via apt...");
    try {
      await execa("apt-get", ["install", "-y", "ffmpeg"], { stdio: "inherit" });
      // Crée un lien symbolique vers le bon chemin
      await execa("ln", ["-sf", "/usr/bin/ffmpeg", FFMPEG_PATH]);
      console.log("✅ ffmpeg installé");
    } catch {
      // Si apt échoue, télécharge le binaire statique
      console.log("⚠️ apt échoué, téléchargement binaire ffmpeg...");
      await downloadFile(
        "https://johnvansickle.com/ffmpeg/releases/ffmpeg-release-amd64-static.tar.xz",
        join(BIN_DIR, "ffmpeg.tar.xz")
      );
      await execa("tar", ["-xf", join(BIN_DIR, "ffmpeg.tar.xz"), "-C", BIN_DIR, "--wildcards", "*/ffmpeg", "--strip-components=1"]);
      chmodSync(FFMPEG_PATH, 0o755);
      console.log("✅ ffmpeg binaire installé");
    }
  } else {
    console.log("✅ ffmpeg déjà présent");
  }
}

// SSE — progression en temps réel
app.get("/progress", (req, res) => {
  res.setHeader("Content-Type", "text/event-stream");
  res.setHeader("Cache-Control", "no-cache");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders();

  const url = decodeURIComponent(req.query.url || "");
  if (!url || (!url.includes("youtube.com") && !url.includes("youtu.be"))) {
    res.write(`data: ${JSON.stringify({ type: "error", message: "URL YouTube invalide." })}\n\n`);
    return res.end();
  }

  const send = (obj) => res.write(`data: ${JSON.stringify(obj)}\n\n`);

  (async () => {
    try {
      send({ type: "step", step: 1, label: "Extraction des informations…" });

      const { stdout: infoOut } = await execa(YTDLP_PATH, ["--no-playlist", "--print", "%(title)s", url]);
      send({ type: "title", title: infoOut.trim() });

      send({ type: "step", step: 2, label: "Récupération des flux vidéo/audio…" });
      const { stdout } = await execa(YTDLP_PATH, [
        "--no-playlist", "-f", "bestvideo[ext=mp4]+bestaudio[ext=m4a]/best[ext=mp4]/best",
        "--get-url", url,
      ]);

      const urls = stdout.trim().split("\n").filter(Boolean);
      const id = Date.now();

      if (urls.length === 1) {
        send({ type: "done", id, single: true, videoUrl: urls[0] });
        return res.end();
      }

      send({ type: "step", step: 3, label: "Téléchargement de la vidéo…", progress: 0 });
      const videoPath = join(TMP_DIR, `video_${id}.mp4`);
      await downloadFile(urls[0], videoPath, (p) => send({ type: "progress", step: 3, progress: p }));

      send({ type: "step", step: 4, label: "Téléchargement de l'audio…", progress: 0 });
      const audioPath = join(TMP_DIR, `audio_${id}.m4a`);
      await downloadFile(urls[1], audioPath, (p) => send({ type: "progress", step: 4, progress: p }));

      send({ type: "step", step: 5, label: "Fusion vidéo + audio avec ffmpeg…" });
      const outputPath = join(TMP_DIR, `output_${id}.mp4`);
      await execa(FFMPEG_PATH, [
        "-i", videoPath, "-i", audioPath,
        "-c:v", "copy", "-c:a", "aac", "-y", outputPath,
      ]);

      unlinkSync(videoPath);
      unlinkSync(audioPath);

      send({ type: "done", id });
      res.end();

    } catch (err) {
      console.error("Erreur:", err.stderr || err.message);
      send({ type: "error", message: err.stderr || err.message });
      res.end();
    }
  })();
});

// Téléchargement du fichier fusionné
app.get("/download/:id", (req, res) => {
  const outputPath = join(TMP_DIR, `output_${req.params.id}.mp4`);
  if (!existsSync(outputPath)) return res.status(404).json({ error: "Fichier introuvable ou expiré." });
  res.download(outputPath, "video.mp4", (err) => {
    if (!err) { try { unlinkSync(outputPath); } catch {} }
  });
});

app.get("/health", (_req, res) => res.json({ status: "ok" }));

// Démarre le serveur après avoir installé les binaires
setupBinaries().then(() => {
  app.listen(PORT, () => console.log(`✅ Serveur démarré sur http://localhost:${PORT}`));
}).catch((err) => {
  console.error("❌ Erreur setup:", err.message);
  process.exit(1);
});