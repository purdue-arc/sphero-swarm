import { app, BrowserWindow, ipcMain } from "electron";
import path from "path";
import { existsSync } from "fs";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "url";
import { spawn, spawnSync } from "child_process";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const constantsPath = path.resolve(__dirname, "../../constants.json");

type UvCommand = {
  executable: string;
};

function getUvCommand(): UvCommand {
  const repoRoot = path.resolve(__dirname, "../../");

  if (!existsSync(path.join(repoRoot, "pyproject.toml"))) {
    throw new Error("pyproject.toml not found. Run the GUI from the repository root.");
  }

  if (!existsSync(path.join(repoRoot, "uv.lock"))) {
    throw new Error("uv.lock not found. Install dependencies with uv before launching the GUI.");
  }

  const uvCheck = spawnSync("uv", ["--version"], { shell: false });
  if (uvCheck.status !== 0) {
    throw new Error("uv is required but was not found on PATH.");
  }

  return { executable: "uv" };
}

function getConfig() {
  return new Promise((resolve, reject) => {
    const uvCmd = getUvCommand();
    const repoRoot = path.resolve(__dirname, "../../");
    const moduleFolder = path.join(__dirname, "../link");
    const pythonProcess = spawn(uvCmd.executable, ["run", "--project", repoRoot, "python", "-m", "gui"], {
      cwd: moduleFolder,
      stdio: "pipe",
    });

    let dataString = "";
    pythonProcess.stdout.on("data", (data) => { dataString += data.toString(); });
    pythonProcess.stderr.on("data", (data) => { console.error(`Python Error: ${data}`); });
    pythonProcess.on("close", (code) => {
      if (code !== 0) { reject(new Error(`Python process exited with code ${code}`)); return; }
      try { resolve(JSON.parse(dataString)); }
      catch (error: any) { reject(new Error(`Failed to parse JSON: ${error.message}`)); }
    });
  });
}

let spheroProcess: any = null;
let controlsProcess: any = null;
let algorithmProcess: any = null;
const expectedControlsExitPids = new Set<number>();

function getListeningPidsForPort(port: number): number[] {
  if (process.platform !== "win32") return [];

  const result = spawnSync("netstat", ["-ano", "-p", "tcp"], {
    shell: false,
    windowsHide: true,
    encoding: "utf8",
  });

  if (result.status !== 0 || !result.stdout) return [];

  const suffix = `:${port}`;
  const pids = new Set<number>();

  for (const rawLine of result.stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line.startsWith("TCP")) continue;

    const cols = line.split(/\s+/);
    // Expected: TCP local-address foreign-address state pid
    if (cols.length < 5) continue;

    const localAddress = cols[1] ?? "";
    const state = cols[3] ?? "";
    const pid = Number(cols[4]);

    if (!localAddress.endsWith(suffix)) continue;
    if (state.toUpperCase() !== "LISTENING") continue;
    if (!Number.isInteger(pid) || pid <= 0) continue;

    pids.add(pid);
  }

  return [...pids];
}

function killWindowsPidTree(pid: number, force = true) {
  const args = ["/pid", String(pid), "/t"];
  if (force) args.push("/f");
  spawnSync("taskkill", args, { shell: false, windowsHide: true });
}

function cleanupOrphanedControlsServer(port = 6768) {
  if (process.platform !== "win32") return;

  const pids = getListeningPidsForPort(port);
  if (pids.length === 0) return;

  for (const pid of pids) {
    // Best-effort cleanup for stale controls servers that survived abrupt exits.
    killWindowsPidTree(pid, true);
  }
}

function cleanupOrphanedPerceptionServers() {
  if (process.platform !== "win32") return;

  const perceptionPorts = [6767, 6770, 6771];
  const pids = new Set<number>();

  for (const port of perceptionPorts) {
    for (const pid of getListeningPidsForPort(port)) {
      pids.add(pid);
    }
  }

  if (pids.size === 0) return;

  for (const pid of pids) {
    // Best-effort cleanup for stale perception servers that survive interrupts.
    killWindowsPidTree(pid, true);
  }
}

function cleanupOrphanedAlgorithmServer() {
  if (process.platform !== "win32") return;
  for (const pid of getListeningPidsForPort(6769)) killWindowsPidTree(pid, true);
}

function startAlgorithm() {
  if (algorithmProcess) return false;
  cleanupOrphanedAlgorithmServer();
  const repoRoot = path.resolve(__dirname, "../../");
  const child = spawn(getUvCommand().executable,
    ["run", "--project", repoRoot, "python", "-u", "-m", "gui_driver"],
    { cwd: repoRoot, stdio: "pipe", env: { ...process.env, PYTHONUNBUFFERED: "1" } });
  algorithmProcess = child;
  child.stdout.on("data", (data: Buffer) => process.stdout.write(data));
  child.stderr.on("data", (data: Buffer) => process.stderr.write(data));
  child.on("error", (error: Error) => console.error("Algorithm failed:", error));
  child.on("close", () => { if (algorithmProcess === child) algorithmProcess = null; });
  return true;
}

function stopAlgorithm() {
  if (algorithmProcess) terminateProcessTree(algorithmProcess, true);
  algorithmProcess = null;
  cleanupOrphanedAlgorithmServer();
}

function sendControlCommand(command: object): Promise<void> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket("ws://localhost:6768");
    const timer = setTimeout(() => { ws.close(); reject(new Error("Controls server timed out")); }, 1500);
    ws.addEventListener("open", () => {
      ws.send(JSON.stringify(command));
      clearTimeout(timer);
      setTimeout(() => ws.close(), 75);
      resolve();
    }, { once: true });
    ws.addEventListener("error", () => { clearTimeout(timer); reject(new Error("Controls server unavailable")); }, { once: true });
  });
}

async function stopControlsGracefully() {
  if (!controlsProcess) return;
  const child = controlsProcess;
  try { await sendControlCommand({ type: "shutdown" }); } catch { /* process may already be gone */ }
  if (child.exitCode === null) {
    await Promise.race([
      new Promise<void>(resolve => child.once("close", () => resolve())),
      new Promise<void>(resolve => setTimeout(resolve, 20000)),
    ]);
  }
  if (controlsProcess === child) stopControls(true);
}

function terminateProcessTree(child: any, force = false) {
  if (!child || child.killed || typeof child.pid !== "number") return;

  if (process.platform === "win32") {
    // On Windows, kill the full process tree so uv and spawned python both exit.
    killWindowsPidTree(child.pid, force);
    return;
  }

  try {
    child.kill(force ? "SIGKILL" : "SIGTERM");
  } catch (error) {
    console.error("Failed to terminate child process:", error);
  }
}

const DEFAULT_PERCEPTION_CONFIG = {
  inputSource: "oakd",
  model: "./models/bestv3.pt",
  conf: 0.25,
  imgsz: 640,
  grid: false,
  locked: false,
  latency: false,
  colorFilter: true,
  brightThresh: 130,
};

function normalizeConstantsForSave(raw: any) {
  const n = Math.max(
    1,
    Number(raw?.N_SPHEROS ?? raw?.SPHERO_TAGS?.length ?? raw?.INITIAL_POSITIONS?.length ?? 1)
  );

  const tags = Array.isArray(raw?.SPHERO_TAGS) ? [...raw.SPHERO_TAGS] : [];
  const positions = Array.isArray(raw?.INITIAL_POSITIONS)
    ? raw.INITIAL_POSITIONS.map((p: any) => [Number(p?.[0] ?? 0), Number(p?.[1] ?? 0)])
    : [];
  const traits = Array.isArray(raw?.INITIAL_TRAITS) ? [...raw.INITIAL_TRAITS] : [];

  while (tags.length < n) tags.push("SB-XXXX");
  while (positions.length < n) positions.push([0, 0]);
  while (traits.length < n) traits.push("tail");

  const normalizedTraits = traits
    .slice(0, n)
    .map((t: any) => (t === "head" ? "head" : "tail"));
  if (!normalizedTraits.includes("head")) normalizedTraits[0] = "head";

  return {
    N_SPHEROS: n,
    SPHERO_TAGS: tags.slice(0, n),
    INITIAL_POSITIONS: positions.slice(0, n),
    INITIAL_TRAITS: normalizedTraits,
  };
}

function startSpheroSpotter(config: any = {}) {
  if (spheroProcess) { console.log("Sphero Spotter already running"); return; }
  const cfg = { ...DEFAULT_PERCEPTION_CONFIG, ...config };
  const uvCmd = getUvCommand();
  const repoRoot = path.resolve(__dirname, "../../");
  const moduleFolder = path.join(__dirname, "../../perception");

  // Prevent stale perception instances from keeping camera/ports active.
  cleanupOrphanedPerceptionServers();

  // -s = WebSocket server mode. --wait-for-start: the camera opens on a blank
  // white frame, so nothing is detected until "Start detecting" is pressed.
  const pyArgs = ["run", "--project", repoRoot, "python", "sphero_spotter.py", "-s", "--wait-for-start"];

  if (cfg.inputSource === "webcam") {
    pyArgs.push("-w");
  } else if (cfg.inputSource === "video" && cfg.videoPath) {
    pyArgs.push("-v", cfg.videoPath);
  }
  // // oakd = no flag needed

  if (cfg.colorFilter) {
    // Colour filtering replaces the model: the filter's blobs are the
    // detections handed to the algorithms. The mask goes out on its own
    // stream, which perception only renders while the GUI is showing it.
    pyArgs.push("-b");
    if (Number.isFinite(cfg.brightThresh)) {
      pyArgs.push("--bright-thresh", String(Math.round(cfg.brightThresh)));
    }
  } else {
    pyArgs.push("-m", cfg.model);
    pyArgs.push("--conf", String(cfg.conf));
    pyArgs.push("--imgsz", String(cfg.imgsz));
  }
  if (cfg.grid) pyArgs.push("-g");
  if (cfg.locked) pyArgs.push("-l");
  if (cfg.latency) pyArgs.push("-t");

  const child = spawn(uvCmd.executable, pyArgs, { cwd: moduleFolder, stdio: "pipe" });
  spheroProcess = child;
  child.stderr.on("data", (data: any) => { console.error(`Python error: ${data.toString()}`); });
  child.on("close", (code: any, signal: any) => {
    console.log(`Sphero Spotter exited (code=${code}, signal=${signal})`);
    if (spheroProcess === child) spheroProcess = null;
  });
  return true;
}

function stopSpheroSpotter(force = false) {
  if (spheroProcess) {
    console.log("Stopping Sphero Spotter...");
    terminateProcessTree(spheroProcess, force);
    spheroProcess = null;
  }

  // Also clean up stale listeners if PID tracking missed an orphaned child.
  cleanupOrphanedPerceptionServers();
  return true;
}

function stopControls(force = false) {
  if (controlsProcess) {
    console.log("Stopping controls server...");
    if (typeof controlsProcess.pid === "number") {
      expectedControlsExitPids.add(controlsProcess.pid);
    }
    terminateProcessTree(controlsProcess, force);
    controlsProcess = null;
  }

  // Also clean up any stale listener if a previous run was interrupted.
  cleanupOrphanedControlsServer(6768);
  return true;
}

function startControls(config: any = {}) {
  if (controlsProcess) { console.log("Controls already running"); return; }
  const uvCmd = getUvCommand();
  const repoRoot = path.resolve(__dirname, "../../");
  const moduleFolder = path.join(__dirname, "../../");

  // Prevent bind failures from orphaned servers left by abrupt shutdowns.
  cleanupOrphanedControlsServer(6768);

  console.log(`Starting controls server with uv: uv run --project ${repoRoot} python -u -m controls.Controls_Server -s`);

  controlsProcess = spawn(
    uvCmd.executable,
    ["run", "--project", repoRoot, "python", "-u", "-m", "controls.Controls_Server", "-s"],
    {
      cwd: moduleFolder,
      stdio: "pipe",
      env: {
        ...process.env,
        PYTHONUNBUFFERED: "1",
      },
    }
  );
  const child = controlsProcess;

  controlsProcess.stdout.on("data", (data: any) => {
    process.stdout.write(data.toString());
  });
  controlsProcess.stderr.on("data", (data: any) => {
    process.stderr.write(data.toString());
  });
  controlsProcess.on("error", (error: any) => {
    console.error(`Controls server failed to start: ${error?.message ?? error}`);
  });
  const startedProcessPid = typeof controlsProcess.pid === "number" ? controlsProcess.pid : null;
  controlsProcess.on("close", (code: any, signal: any) => {
    if (startedProcessPid !== null && expectedControlsExitPids.has(startedProcessPid)) {
      expectedControlsExitPids.delete(startedProcessPid);
      console.log(`Controls server stopped (code=${code}, signal=${signal})`);
    } else {
      console.log(`Controls server exited (code=${code}, signal=${signal})`);
    }
    if (controlsProcess === child) controlsProcess = null;
  });
  return true;
}

function waitForControlsStartup(windowMs = 15000, pollMs = 200): Promise<boolean> {
  const startedAt = Date.now();

  return new Promise((resolve) => {
    const poll = () => {
      if (!controlsProcess) {
        resolve(false);
        return;
      }
      if (Date.now() - startedAt >= windowMs) { resolve(false); return; }

      const ws = new WebSocket("ws://localhost:6768");
      ws.addEventListener("open", () => { ws.close(); resolve(true); }, { once: true });
      ws.addEventListener("error", () => {
        ws.close();
        if (Date.now() - startedAt >= windowMs) resolve(false);
        else setTimeout(poll, pollMs);
      }, { once: true });
    };

    poll();
  });
}

ipcMain.handle("start-sphero-spotter", async (_event, config) => {
  await constantsWriteQueue;
  startSpheroSpotter(config);
  return { status: "started" };
});
ipcMain.handle("stop-sphero-spotter", async () => { stopSpheroSpotter(); return { status: "stopped" }; });
ipcMain.handle("get-constants", async () => {
  try { return await getConfig(); }
  catch (error) { console.error("Error getting Python constants:", error); throw error; }
});
ipcMain.handle("quit-app", () => { app.quit(); });
ipcMain.handle("start-controls", async () => {
  const started = startControls();
  const ready = await waitForControlsStartup();
  return { status: ready ? (started ? "started" : "already-running") : "failed" };
});
ipcMain.handle("stop-controls", async () => {
  await stopControlsGracefully();
  return { status: "stopped" };
});
ipcMain.handle("refresh-controls", async () => {
  await stopControlsGracefully();
  const started = startControls();
  if (!started) {
    return { status: "failed" };
  }

  const ready = await waitForControlsStartup();
  return { status: ready ? "started" : "failed" };
});
ipcMain.handle("get-service-status", () => ({
  controls: Boolean(controlsProcess), perception: Boolean(spheroProcess), algorithm: Boolean(algorithmProcess),
}));
ipcMain.handle("restart-perception", async (_event, config) => {
  stopSpheroSpotter(true);
  await new Promise(resolve => setTimeout(resolve, 350));
  await constantsWriteQueue;
  startSpheroSpotter(config);
  return { status: "started" };
});
ipcMain.handle("start-algorithm", () => ({ status: startAlgorithm() ? "started" : "already-running" }));
ipcMain.handle("stop-algorithm", () => { stopAlgorithm(); return { status: "stopped" }; });
ipcMain.handle("restart-algorithm", async () => {
  stopAlgorithm();
  await new Promise(resolve => setTimeout(resolve, 350));
  startAlgorithm();
  return { status: "started" };
});
ipcMain.handle("splash-button-clicked", () => {
  showMainAndCloseSplash();
  return { status: "splash-dismissed" };
});
const GENERAL_SETTINGS_KEYS = [
  "GRID_WIDTH", "GRID_HEIGHT",
  "SPHERO_SPEED", "SPHERO_DIAGONAL_SPEED", "ROLL_DURATION", "TURN_DURATION",
  "SIM_SPEED", "SIM_DIST", "FRAMES", "SPHERO_SIM_RADIUS", "MAX_MONOMERS",
  "EPSILON", "ARC_ROTATION",
] as const;

async function readConstantsFile() {
  let content: string;
  try {
    content = await readFile(constantsPath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return {};
    throw error;
  }
  const constants = JSON.parse(content);
  if (!constants || typeof constants !== "object" || Array.isArray(constants)) {
    throw new Error("constants.json must contain a JSON object");
  }
  return constants;
}

// Both settings handlers share this queue because they update the same file.
let constantsWriteQueue: Promise<void> = Promise.resolve();

function updateConstantsFile(update: (existing: Record<string, any>) => Record<string, any>) {
  const operation = constantsWriteQueue.then(async () => {
    const existing = await readConstantsFile();
    const next = update(existing);
    const tempPath = `${constantsPath}.${randomUUID()}.tmp`;
    try {
      await writeFile(tempPath, JSON.stringify(next, null, 2) + "\n", { flag: "wx" });
      await rename(tempPath, constantsPath);
    } finally {
      await rm(tempPath, { force: true });
    }
  });
  constantsWriteQueue = operation.catch(() => undefined);
  return operation;
}

ipcMain.handle("save-constants", async (_event, constants) => {
  try {
    const roster = normalizeConstantsForSave(constants);
    const settings = Object.fromEntries(
      GENERAL_SETTINGS_KEYS.filter(key => Object.hasOwn(constants, key)).map(key => [key, constants[key]])
    );
    await updateConstantsFile(existing => ({ ...existing, ...settings, ...roster }));
    return { status: "saved" };
  } catch (error) { console.error("Error saving constants:", error); throw error; }
});

const PERCEPTION_TUNING_KEYS = [
  "BRIGHT_THRESH",
  "BRIGHT_MIN_AREA",
  "BRIGHT_MAX_AREA",
  "BRIGHT_BLUR",
  "BRIGHT_MATCH_DIST",
  "BRIGHT_MAX_BLOBS",
  "MERGE_SPLIT",
  "MERGE_AREA_RATIO",
  "MERGE_PEAK_SEP",
];

ipcMain.handle("get-perception-tuning", async () => {
  try {
    await constantsWriteQueue;
    const constants = await readConstantsFile();
    return constants.PERCEPTION ?? {};
  } catch (error) {
    console.error("Error reading perception tuning:", error);
    return {};
  }
});

ipcMain.handle("save-perception-tuning", async (_event, values) => {
  const clean: Record<string, number | boolean> = {};
  for (const key of PERCEPTION_TUNING_KEYS) {
    const v = values?.[key];
    if (typeof v === "number" && Number.isFinite(v)) clean[key] = v;
    else if (typeof v === "boolean") clean[key] = v;
  }
  if (Object.keys(clean).length === 0) return { status: "nothing-to-save" };

  try {
    await updateConstantsFile(existing => ({
      ...existing,
      PERCEPTION: { ...existing.PERCEPTION, ...clean },
    }));
    return { status: "saved", saved: clean };
  } catch (error) {
    console.error("Error saving perception tuning:", error);
    throw error;
  }
});

ipcMain.handle("app-render-complete", () => {
  sendSplashProgress(100);
  return { status: "progress-complete" };
});

let appReadyTime: number | null = null;

// Signal from the React app that it has fully mounted and is ready to show
ipcMain.handle("app-ready", () => {
  appReadyTime = Date.now();
  showMainAndCloseSplash();
});

let splashWindow: BrowserWindow | null = null;
let mainWindow: BrowserWindow | null = null;
let mainWindowCreatedTime: number | null = null;

function sendSplashProgress(pct: number) {
  if (splashWindow && !splashWindow.isDestroyed()) {
    splashWindow.webContents.send("splash-progress", pct);
  }
}

function showMainAndCloseSplash() {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.show();
  }

  if (splashWindow && !splashWindow.isDestroyed()) {
    setTimeout(() => {
      if (splashWindow && !splashWindow.isDestroyed()) {
        splashWindow.close();
      }
      splashWindow = null;
    }, 300);
  }
}

function createSplashWindow() {
  splashWindow = new BrowserWindow({
    fullscreen: true,
    frame: false,
    transparent: false,
    backgroundColor: "#060c14",
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  splashWindow.loadFile(path.join(__dirname, "splash.html"));
  splashWindow.on("closed", () => { splashWindow = null; });
}

function createMainWindow() {
  mainWindowCreatedTime = Date.now();
  mainWindow = new BrowserWindow({
    fullscreen: true,
    show: false, // Hidden until React signals ready
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  const contents = mainWindow.webContents;
  contents.on("before-input-event", (event, input) => {
    const zoomModifier = process.platform === "darwin" ? input.meta : input.control;
    const zoomInKey = input.key === "+" || input.key === "=" || input.code === "NumpadAdd";
    if (input.type !== "keyDown" || !zoomModifier || input.alt || !zoomInKey) return;

    event.preventDefault();
    contents.setZoomFactor(Math.min(3, Math.round((contents.getZoomFactor() + 0.1) * 100) / 100));
  });

  mainWindow.loadURL("http://localhost:5173");
  mainWindow.on("closed", () => { mainWindow = null; });

  let progress = 0;
  const progressInterval = setInterval(() => {
    const step = progress < 60 ? Math.random() * 12 + 4 : Math.random() * 2 + 0.5;
    progress = Math.min(progress + step, 95); // Cap at 95 — jumps to 100 on app-ready
    sendSplashProgress(Math.round(progress));
    if (progress >= 95) clearInterval(progressInterval);
  }, 500);
}

app.whenReady().then(() => {
  createSplashWindow();
  createMainWindow();
  try { startAlgorithm(); } catch (error) { console.error("Algorithm startup failed:", error); }
});

let quitting = false;
app.on("before-quit", (event) => {
  if (quitting) return;
  event.preventDefault();
  quitting = true;
  void stopControlsGracefully().finally(() => {
    stopSpheroSpotter(true);
    stopAlgorithm();
    app.quit();
  });
});

app.on("will-quit", () => {
  stopControls(true);
  stopSpheroSpotter(true);
  stopAlgorithm();
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});

process.on("SIGINT", () => {
  stopControls(true);
  stopSpheroSpotter(true);
  stopAlgorithm();
  app.quit();
});

process.on("SIGTERM", () => {
  stopControls(true);
  stopSpheroSpotter(true);
  stopAlgorithm();
  app.quit();
});

process.on("exit", () => {
  stopControls(true);
  stopSpheroSpotter(true);
  stopAlgorithm();
});
