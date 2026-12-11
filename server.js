// TikTok Patcher - local server. Needs Node 18+ and ffmpeg/ffprobe on PATH.
const http = require("http");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, execFile } = require("child_process");

const PORT = 5173;
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), "ttpatch-"));
const jobs = {};

// Quality ranks: crf + bitrate cap (Mbps) for normal / shield patch
const RANKS = {
  S: { crf: 12, normal: 40, shield: 80 },
  A: { crf: 16, normal: 25, shield: 50 },
  B: { crf: 20, normal: 15, shield: 30 },
  C: { crf: 23, normal: 8, shield: 15 },
};

function probe(file) {
  return new Promise((res, rej) => {
    execFile(
      "ffprobe",
      ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height:format=duration", "-of", "json", file],
      (e, out) => {
        if (e) return rej(new Error("ffprobe failed. Is ffmpeg installed and on PATH?"));
        const j = JSON.parse(out);
        res({ w: j.streams[0].width, h: j.streams[0].height, dur: parseFloat(j.format.duration) || 1 });
      }
    );
  });
}

function buildArgs(inp, outp, o, info) {
  const rank = RANKS[o.rank] || RANKS.A;
  const portrait = o.orient === "auto" ? info.h >= info.w : o.orient === "portrait";
  // Shield patch upscales to 4K so TikTok's re-encode keeps more detail
  let [W, H] = o.shield && !o.antilag ? (o.mobile ? [1440, 2560] : [2160, 3840]) : [1080, 1920];
  if (!portrait) [W, H] = [H, W];

  const f = [];
  if (o.fit === "fill") f.push(`scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos`, `crop=${W}:${H}`);
  else f.push(`scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos`, `pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black`);

  const fps = o.mobile ? Math.min(o.fps, 60) : o.fps; // phones struggle past 60fps
  if (o.interpolate) f.push(`minterpolate=fps=${fps}:mi_mode=mci:mc_mode=aobmc:me_mode=bidir:vsbmc=1`);
  else f.push(`fps=${fps}`);

  if (o.sharpen) f.push("unsharp=5:5:0.7:5:5:0.0");
  if (o.shield && o.grain && !o.antilag) f.push("noise=alls=2:allf=t"); // light grain keeps encoders from smoothing detail
  f.push("format=yuv420p");

  const br = o.antilag ? 7 : o.shield ? rank.shield : rank.normal;
  const crf = o.antilag ? 17 : rank.crf;
  const level = o.shield && !o.antilag ? (o.mobile ? "5.1" : "5.2") : "4.2";

  return [
    "-y", "-i", inp,
    "-vf", f.join(","),
    "-c:v", "libx264", "-preset", o.preset || "slow",
    "-profile:v", "high", "-level", level,
    "-crf", String(crf),
    "-maxrate", `${br}M`, "-bufsize", `${o.antilag ? 10 : br * 2}M`,
    "-g", String(fps * 2), "-bf", o.mobile ? "2" : "3", "-refs", o.mobile ? "3" : "4",
    ...(o.mobile ? ["-flags", "+cgop"] : []), "-fps_mode", "cfr",
    "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709",
    "-c:a", "aac", "-b:a", o.mobile ? "192k" : "320k", "-ar", "48000", "-ac", "2",
    "-movflags", "+faststart",
    "-progress", "pipe:1", "-nostats",
    outp,
  ];
}

async function startJob(id, inp, o) {
  const job = jobs[id];
  try {
    const info = await probe(inp);
    const outp = path.join(TMP, id + "-patched.mp4");
    job.out = outp;
    const ff = spawn("ffmpeg", buildArgs(inp, outp, o, info));
    let err = "";
    ff.stderr.on("data", (d) => (err = (err + d).slice(-2000)));
    ff.stdout.on("data", (d) => {
      const m = /out_time_ms=(\d+)/.exec(d.toString());
      if (m) job.progress = Math.min(0.99, m[1] / 1e6 / info.dur);
    });
    ff.on("error", () => { job.status = "error"; job.error = "ffmpeg not found on PATH."; });
    ff.on("close", (code) => {
      if (code === 0) { job.status = "done"; job.progress = 1; job.size = fs.statSync(outp).size; }
      else { job.status = "error"; job.error = err; }
      fs.unlink(inp, () => {});
    });
  } catch (e) {
    job.status = "error";
    job.error = e.message;
  }
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url, "http://x");

  if (req.method === "GET" && (url.pathname === "/" || url.pathname === "/index.html")) {
    res.writeHead(200, { "Content-Type": "text/html" });
    return fs.createReadStream(path.join(__dirname, "public", "index.html")).pipe(res);
  }

  if (req.method === "POST" && url.pathname === "/upload") {
    const id = Math.random().toString(36).slice(2, 10);
    const inp = path.join(TMP, id + "-in");
    const q = url.searchParams;
    const o = {
      rank: q.get("rank") || "A",
      fps: Math.min(240, Math.max(24, parseInt(q.get("fps")) || 60)),
      shield: q.get("shield") === "1",
      antilag: q.get("antilag") === "1",
      mobile: q.get("mobile") === "1",
      grain: q.get("grain") === "1",
      sharpen: q.get("sharpen") === "1",
      interpolate: q.get("interpolate") === "1",
      fit: q.get("fit") || "fit",
      orient: q.get("orient") || "auto",
      preset: ["medium", "slow", "slower"].includes(q.get("preset")) ? q.get("preset") : "slow",
    };
    jobs[id] = { status: "running", progress: 0 };
    const ws = fs.createWriteStream(inp);
    req.pipe(ws);
    ws.on("finish", () => {
      startJob(id, inp, o);
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ id }));
    });
    return;
  }

  if (req.method === "GET" && url.pathname.startsWith("/status/")) {
    const j = jobs[url.pathname.split("/")[2]];
    res.writeHead(j ? 200 : 404, { "Content-Type": "application/json" });
    return res.end(JSON.stringify(j ? { status: j.status, progress: j.progress, error: j.error, size: j.size } : {}));
  }

  if (req.method === "GET" && url.pathname.startsWith("/download/")) {
    const j = jobs[url.pathname.split("/")[2]];
    if (!j || j.status !== "done") { res.writeHead(404); return res.end(); }
    res.writeHead(200, { "Content-Type": "video/mp4", "Content-Disposition": 'attachment; filename="patched.mp4"' });
    return fs.createReadStream(j.out).pipe(res);
  }

  res.writeHead(404);
  res.end();
});

server.listen(PORT, "127.0.0.1", () => console.log(`TikTok Patcher: http://localhost:${PORT}`));
process.on("SIGINT", () => { fs.rmSync(TMP, { recursive: true, force: true }); process.exit(); });
