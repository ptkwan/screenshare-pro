const { app, BrowserWindow, desktopCapturer, ipcMain, Notification, session, screen } = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile, spawn } = require('child_process');
const { autoUpdater } = require('electron-updater');
const musicBot = require('./music-bot');

process.on('uncaughtException', (error) => console.error('Erro Crítico:', error));
process.on('unhandledRejection', (reason) => console.error('Promessa Rejeitada:', reason));

// ==========================================
// CONFIGURAÇÕES DO APP (igual às do Discord pra tela preta): aceleração de
// hardware e método de captura de tela. Ficam num JSON na pasta de dados do
// app; a aceleração precisa ser decidida ANTES do app iniciar, por isso é
// lida aqui no topo (mudar ela pede reiniciar).
// ==========================================
const SETTINGS_FILE = path.join(app.getPath('userData'), 'app-settings.json');
const DEFAULT_SETTINGS = { hardwareAcceleration: true, captureMethod: 'legacy' };
const ALLOWED_SETTINGS = {
    hardwareAcceleration: v => typeof v === 'boolean',
    captureMethod: v => v === 'legacy' || v === 'modern',
};

function loadAppSettings() {
    try {
        return { ...DEFAULT_SETTINGS, ...JSON.parse(fs.readFileSync(SETTINGS_FILE, 'utf8')) };
    } catch (e) {
        return { ...DEFAULT_SETTINGS };
    }
}
let appSettings = loadAppSettings();
// O que vale NESSA execução (a aceleração só muda depois de reiniciar)
const hardwareAccelerationAtStartup = appSettings.hardwareAcceleration !== false;
if (!hardwareAccelerationAtStartup) app.disableHardwareAcceleration();

let mainWindow;
let activeCapture = null; // instância do LoopbackCapture em uso no momento (só uma por vez)

function createWindow() {
    mainWindow = new BrowserWindow({
        width: 1280,
        minWidth: 940, // mesmo mínimo do Discord: abaixo disso as 3 colunas não cabem
        minHeight: 500,
        height: 720,
        backgroundColor: '#313338', // evita o "flash" branco antes da página carregar
        webPreferences: {
            preload: path.join(__dirname, 'preload.js'),
            contextIsolation: true,
            nodeIntegration: false,
            // Quem compartilha tela normalmente está jogando com o app em segundo
            // plano/coberto -- sem isso o Chromium reduz a taxa de timers/render da
            // janela e o vídeo enviado engasga.
            backgroundThrottling: false
        }
    });

    mainWindow.setMenu(null);
    mainWindow.loadFile('index.html');
}

// ==========================================
// ATUALIZAÇÃO AO ABRIR (igual ao Discord)
// ==========================================
// Antes: checkForUpdatesAndNotify() baixava em segundo plano, mostrava uma
// notificação do Windows e só instalava ao fechar o app -- pelo instalador
// com assistente, que aparecia pedindo pra atualizar. Agora: uma janelinha
// (splash) procura atualização ANTES de abrir o app; se tiver, baixa, instala
// em silêncio e reabre já na versão nova. Se não tiver (ou der erro / demorar
// demais pra responder), abre o app normalmente.
const UPDATE_CHECK_TIMEOUT_MS = 15_000; // sem resposta nesse tempo = abre o app mesmo assim
const BACKGROUND_CHECK_INTERVAL_MS = 60 * 60 * 1000; // com o app aberto, procura de novo a cada hora

let splashWindow = null;
let splashStatus = { text: 'Iniciando...', progress: null };
let mainOpened = false;

function createSplashWindow() {
    splashWindow = new BrowserWindow({
        width: 300,
        height: 340,
        frame: false,
        resizable: false,
        maximizable: false,
        center: true,
        show: false,
        backgroundColor: '#2b2d31',
        webPreferences: { contextIsolation: true, nodeIntegration: false }
    });
    splashWindow.loadFile('splash.html');
    splashWindow.once('ready-to-show', () => splashWindow.show());
    // Reaplica o último status quando a página termina de carregar (o
    // updater pode mandar status antes disso)
    splashWindow.webContents.on('did-finish-load', () => setSplashStatus(splashStatus.text, splashStatus.progress));
}

function setSplashStatus(text, progress = null) {
    splashStatus = { text, progress };
    if (!splashWindow || splashWindow.isDestroyed()) return;
    const progressArg = typeof progress === 'number' ? progress.toFixed(1) : 'null';
    splashWindow.webContents
        .executeJavaScript(`window.setStatus && window.setStatus(${JSON.stringify(text)}, ${progressArg})`)
        .catch(() => { /* página ainda carregando -- did-finish-load reaplica */ });
}

function openMainAndCloseSplash() {
    if (mainOpened) return;
    mainOpened = true;
    // Abre a principal ANTES de fechar o splash -- senão, sem nenhuma janela
    // aberta, o 'window-all-closed' encerraria o app.
    createWindow();
    mainWindow.once('ready-to-show', () => {
        if (splashWindow && !splashWindow.isDestroyed()) splashWindow.close();
        splashWindow = null;
    });
    setInterval(() => autoUpdater.checkForUpdates().catch(() => {}), BACKGROUND_CHECK_INTERVAL_MS);
}

function startUpdateCheck() {
    autoUpdater.autoDownload = true;
    // Atualização achada com o app já aberto (checagem de hora em hora, ou a
    // primeira que demorou mais que o timeout) não derruba ninguém no meio de
    // uma chamada: instala em silêncio quando o app for fechado.
    autoUpdater.autoInstallOnAppQuit = true;

    let downloading = false;
    const timeout = setTimeout(() => { if (!downloading) openMainAndCloseSplash(); }, UPDATE_CHECK_TIMEOUT_MS);

    autoUpdater.on('checking-for-update', () => { if (!mainOpened) setSplashStatus('Procurando atualizações...'); });
    autoUpdater.on('update-available', (info) => {
        if (mainOpened) return;
        downloading = true;
        clearTimeout(timeout);
        setSplashStatus(`Baixando atualização ${info.version}...`, 0);
    });
    autoUpdater.on('download-progress', (p) => { if (!mainOpened) setSplashStatus('Baixando atualização...', p.percent); });
    autoUpdater.on('update-not-available', () => {
        clearTimeout(timeout);
        setSplashStatus('Iniciando...');
        openMainAndCloseSplash();
    });
    autoUpdater.on('update-downloaded', () => {
        if (mainOpened) {
            console.log('Atualização baixada com o app aberto -- instala em silêncio ao fechar.');
            return;
        }
        setSplashStatus('Instalando...');
        // isSilent=true: sem o assistente do instalador; isForceRunAfter=true: reabre o app sozinho
        setImmediate(() => autoUpdater.quitAndInstall(true, true));
    });
    autoUpdater.on('error', (error) => {
        console.error('Erro no auto-update:', error);
        clearTimeout(timeout);
        openMainAndCloseSplash();
    });

    autoUpdater.checkForUpdates().catch(() => { /* já tratado no 'error' */ });
}

// Método de captura "alternativo": o renderer chama getDisplayMedia (outro
// caminho de captura do Chromium, diferente do getUserMedia+chromeMediaSource
// antigo) e aqui entregamos a fonte que a pessoa já escolheu na janela
// "Compartilhar tela" do próprio app -- sem abrir o seletor do sistema.
let pendingDisplaySource = null; // { sourceId, audio }

ipcMain.handle('prepare-display-media', (event, payload) => {
    const sourceId = typeof payload?.sourceId === 'string' ? payload.sourceId : null;
    pendingDisplaySource = sourceId ? { sourceId, audio: payload.audio === true } : null;
    return !!pendingDisplaySource;
});

function setupDisplayMediaHandler() {
    session.defaultSession.setDisplayMediaRequestHandler(async (request, callback) => {
        const pending = pendingDisplaySource;
        pendingDisplaySource = null;
        try {
            if (!pending) return callback({});
            const sources = await desktopCapturer.getSources({ types: ['window', 'screen'] });
            const source = sources.find(s => s.id === pending.sourceId);
            if (!source) return callback({});
            callback(pending.audio ? { video: source, audio: 'loopback' } : { video: source });
        } catch (e) {
            console.error('Falha ao entregar a fonte de captura:', e);
            callback({});
        }
    });
}

ipcMain.handle('get-app-settings', () => ({ ...appSettings, hardwareAccelerationActive: hardwareAccelerationAtStartup }));

ipcMain.handle('set-app-setting', (event, key, value) => {
    if (!ALLOWED_SETTINGS[key] || !ALLOWED_SETTINGS[key](value)) return false;
    appSettings = { ...appSettings, [key]: value };
    try {
        fs.writeFileSync(SETTINGS_FILE, JSON.stringify(appSettings, null, 2));
        return true;
    } catch (e) {
        console.error('Falha ao salvar configurações:', e);
        return false;
    }
});

ipcMain.on('restart-app', () => {
    app.relaunch();
    app.exit(0);
});

// Diagnóstico pra tela preta: placas de vídeo (qual está ativa), aceleração e
// monitores (HDR / 10 bits). Vai pro log do servidor quando a transmissão
// sai preta -- é o que dá pra ver das máquinas dos amigos sem estar lá.
const GPU_VENDORS = { 0x10de: 'NVIDIA', 0x8086: 'Intel', 0x1002: 'AMD' };
ipcMain.handle('get-diagnostics', async () => {
    let gpus = [];
    try {
        const info = await app.getGPUInfo('basic');
        gpus = (info.gpuDevice || []).map(g => ({
            vendor: GPU_VENDORS[g.vendorId] || `0x${(g.vendorId || 0).toString(16)}`,
            active: !!g.active,
            driver: g.driverVersion || null,
        }));
    } catch (e) { /* sem info de GPU */ }
    const displays = screen.getAllDisplays().map(d => ({
        size: `${d.size.width}x${d.size.height}`,
        scale: d.scaleFactor,
        bitsPerComponent: d.depthPerComponent,
        colorSpace: d.colorSpace || null,
    }));
    return {
        version: app.getVersion(),
        hardwareAcceleration: hardwareAccelerationAtStartup,
        captureMethod: appSettings.captureMethod,
        gpuCompositing: app.getGPUFeatureStatus().gpu_compositing,
        gpus,
        displays,
    };
});

app.whenReady().then(() => {
    setupDisplayMediaHandler();
    startGameScanner();
    // Em modo dev (npm start) não tem o que atualizar -- abre direto
    if (!app.isPackaged) {
        createWindow();
        return;
    }
    createSplashWindow();
    startUpdateCheck();
});

app.on('will-quit', stopGameScanner);

app.on('window-all-closed', () => {
    if (process.platform !== 'darwin') app.quit();
});

ipcMain.on('close-app', () => app.quit());

ipcMain.handle('get-app-version', () => app.getVersion());

// Bot de música (yt-dlp) -- ver music-bot.js
musicBot.register(ipcMain);

// ==========================================
// NOTIFICAÇÃO NATIVA DE NOVA MENSAGEM NO CHAT
// ==========================================
// Fica no Main Process de propósito: quem decide se a janela está "em foco"
// é o próprio SO via BrowserWindow.isFocused(), não o renderer. O renderer
// não é confiável pra essa decisão (poderia ter sido adulterado via devtools,
// ou só estar com `document.hasFocus()` inconsistente entre plataformas) --
// então ele só avisa "chegou mensagem" (+ se já tá olhando esse canal), e
// quem decide se mostra a notificação é sempre o Main.
// Usa `ipcRenderer.send` (fire-and-forget) em vez de `invoke`: não precisa de
// resposta, e isso evita a Promise/round-trip de um `invoke` numa mensagem de
// chat (que pode chegar em rajada) -- mais barato, sem trade-off nenhum aqui,
// já que quem manda o texto pro toast/notificação é sempre string simples,
// não HTML (Notification nativa não faz parsing de markup, então não tem
// risco de injeção mesmo sem escapar o texto).
const MAX_NOTIFICATION_BODY_LENGTH = 200;

ipcMain.on('chat-message-received', (event, payload) => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    // Só pula a notificação quando a pessoa realmente não precisa dela: janela
    // em foco E o canal daquela mensagem já aberto na tela (ela literalmente
    // acabou de ver o texto aparecer). Em foco mas olhando outro canal (ou a
    // área de voz) ainda notifica -- só porque o app tá aberto não quer dizer
    // que ela viu a mensagem.
    const isViewingChannel = payload?.isViewingChannel === true;
    if (mainWindow.isFocused() && isViewingChannel) return;
    if (!Notification.isSupported()) return;

    const channelName = typeof payload?.channelName === 'string' ? payload.channelName : '';
    const userName = typeof payload?.userName === 'string' && payload.userName ? payload.userName : 'Alguém';
    const text = typeof payload?.text === 'string' ? payload.text.slice(0, MAX_NOTIFICATION_BODY_LENGTH) : '';
    if (!text) return;

    const notification = new Notification({
        title: channelName ? `${userName} em #${channelName}` : userName,
        body: text,
        silent: false,
    });
    notification.on('click', () => {
        if (!mainWindow || mainWindow.isDestroyed()) return;
        if (mainWindow.isMinimized()) mainWindow.restore();
        mainWindow.show();
        mainWindow.focus();
    });
    notification.show();
});

ipcMain.handle('GET_SOURCES', async () => {
    const sources = await desktopCapturer.getSources({ types: ['window', 'screen'] });
    // Nunca deixa listar a própria janela do app como fonte pra compartilhar --
    // além de não fazer sentido pra ninguém, se a pessoa escolher "Áudio do
    // Sistema" nessa janela, a captura nativa por processo pega justamente o
    // <audio> do chat de voz tocando localmente e manda de volta pra sala,
    // causando eco pra quem está do outro lado (quem fala ouve a própria voz
    // repetida com atraso).
    const ownSourceId = mainWindow && !mainWindow.isDestroyed() ? mainWindow.getMediaSourceId() : null;
    return sources
        .filter(s => s.id !== ownSourceId)
        .map(s => ({ id: s.id, name: s.name, thumbnail: s.thumbnail.toDataURL() }));
});

// ==========================================
// ÁUDIO POR APLICATIVO (captura só o processo da janela escolhida,
// pra compartilhar o som de um jogo/app específico sem vazar o chat de
// voz do próprio programa — igual o Discord faz)
// ==========================================

// Extrai o HWND do id que o Electron usa pra fontes de janela (ex: "window:7341886:0")
function extractHwndFromSourceId(sourceId) {
    const match = /^window:(\d+):/.exec(sourceId || '');
    return match ? Number(match[1]) : null;
}

// Resolve o HWND pra um PID de processo real, via PowerShell (GetWindowThreadProcessId)
function resolvePidFromHwnd(hwnd) {
    return new Promise((resolve) => {
        // O PowerShell é um processo externo e não entende o sistema de arquivos
        // virtual do asar -- precisa do caminho real do arquivo desempacotado.
        const scriptPath = app.isPackaged
            ? path.join(process.resourcesPath, 'app.asar.unpacked', 'native', 'resolve-window-pid.ps1')
            : path.join(__dirname, 'native', 'resolve-window-pid.ps1');
        execFile(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Hwnd', String(hwnd)],
            { timeout: 5000 },
            (err, stdout) => {
                if (err) { resolve(null); return; }
                const pid = parseInt(stdout.trim(), 10);
                resolve(Number.isFinite(pid) && pid > 0 ? pid : null);
            }
        );
    });
}

// ==========================================
// JANELAS MINIMIZADAS NA LISTA DE "COMPARTILHAR TELA"
// O Chromium não lista janela minimizada (o Windows não deixa capturar), e
// pra quem usa parecia que o app "não reconhecia" os programas -- jogo em
// tela cheia minimiza no Alt+Tab. Listamos elas à parte; escolher uma
// restaura a janela e aí ela vira uma fonte normal.
// ==========================================
function runMinimizedWindowsScript(args) {
    return new Promise((resolve) => {
        const scriptPath = app.isPackaged
            ? path.join(process.resourcesPath, 'app.asar.unpacked', 'native', 'minimized-windows.ps1')
            : path.join(__dirname, 'native', 'minimized-windows.ps1');
        execFile(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, ...args],
            { timeout: 8000, encoding: 'utf8' },
            (err, stdout) => resolve(err ? null : stdout)
        );
    });
}

function ownWindowHandle() {
    if (!mainWindow || mainWindow.isDestroyed()) return null;
    const buf = mainWindow.getNativeWindowHandle();
    return buf.length >= 8 ? Number(buf.readBigUInt64LE(0)) : buf.readUInt32LE(0);
}

ipcMain.handle('get-minimized-windows', async () => {
    if (process.platform !== 'win32') return [];
    const out = await runMinimizedWindowsScript([]);
    if (!out) return [];
    const own = ownWindowHandle();
    return out.split(/\r?\n/)
        .map(line => line.split('\t'))
        .filter(([hwnd, name]) => /^\d+$/.test(hwnd || '') && name && Number(hwnd) !== own)
        .map(([hwnd, name]) => ({ hwnd: Number(hwnd), name: name.trim() }));
});

ipcMain.handle('restore-minimized-window', async (event, hwnd) => {
    if (process.platform !== 'win32' || !Number.isSafeInteger(hwnd) || hwnd <= 0) return null;
    await runMinimizedWindowsScript(['-Restore', String(hwnd)]);
    // A janela leva um instante pra voltar e aparecer pro Chromium
    for (let i = 0; i < 10; i++) {
        await new Promise(r => setTimeout(r, 250));
        const sources = await desktopCapturer.getSources({ types: ['window'] });
        const source = sources.find(s => extractHwndFromSourceId(s.id) === hwnd);
        if (source) return { id: source.id, name: source.name, thumbnail: source.thumbnail.toDataURL() };
    }
    return null;
});

// ==========================================
// DETECÇÃO DE JOGO (igual ao "Não Compartilhando / Transmitir" do Discord)
// O Discord compara os processos abertos com uma lista de executáveis de
// jogos conhecidos. Aqui: uma lista curta dos mais comuns + qualquer .exe
// que esteja numa pasta de jogos (Steam, Epic, Riot, Xbox...). Quando acha,
// avisa o renderer com nome, ícone e a janela do jogo -- e o botão
// "Transmitir" compartilha direto essa janela, com as configurações de jogo.
// ==========================================
const KNOWN_GAMES = {
    'cs2': 'Counter-Strike 2',
    'dota2': 'Dota 2',
    'valorant-win64-shipping': 'VALORANT',
    'league of legends': 'League of Legends',
    'r5apex': 'Apex Legends',
    'r5apex_dx12': 'Apex Legends',
    'fortniteclient-win64-shipping': 'Fortnite',
    'gta5': 'Grand Theft Auto V',
    'gta5_enhanced': 'Grand Theft Auto V',
    'rocketleague': 'Rocket League',
    'overwatch': 'Overwatch 2',
    'rainbowsix': 'Rainbow Six Siege',
    'rainbowsix_vulkan': 'Rainbow Six Siege',
    'tslgame': 'PUBG: BATTLEGROUNDS',
    'cod': 'Call of Duty',
    'project8': 'Deadlock',
    'eldenring': 'ELDEN RING',
    'marvel-win64-shipping': 'Marvel Rivals',
    'robloxplayerbeta': 'Roblox',
    'minecraft.windows': 'Minecraft',
    'cyberpunk2077': 'Cyberpunk 2077',
    'rdr2': 'Red Dead Redemption 2',
};
const GAME_FOLDERS = /\\(steamapps\\common|epic games|riot games|xboxgames|gog galaxy\\games|ubisoft game launcher\\games|ea games)\\/i;
// Coisas que moram nessas pastas mas não são o jogo em si
const NOT_A_GAME = /crash|helper|launcher|updater|setup|install|unins|overlay|anticheat|battleye|redist|prereq|wallpaper|riotclient|leagueclient|^steam(webhelper)?$/i;
const GAME_SCAN_INTERVAL_SECONDS = 10;

let gameScanner = null;
let detectedGame = null; // { pid, hwnd, name, exe, icon }

function pickGame(processes) {
    for (const p of processes) {
        if (!p || !p.name || !p.hwnd) continue;
        const key = p.name.toLowerCase();
        if (KNOWN_GAMES[key]) return { ...p, displayName: KNOWN_GAMES[key] };
        // Minecraft Java roda dentro do javaw.exe -- só dá pra saber pelo título
        if (key === 'javaw' && /^minecraft/i.test(p.title || '')) return { ...p, displayName: 'Minecraft' };
    }
    for (const p of processes) {
        if (!p || !p.name || !p.hwnd || !p.path) continue;
        if (GAME_FOLDERS.test(p.path) && !NOT_A_GAME.test(p.name)) {
            return { ...p, displayName: (p.title || '').trim() || p.name };
        }
    }
    return null;
}

async function setDetectedGame(found) {
    const same = (!found && !detectedGame) || (found && detectedGame && found.pid === detectedGame.pid && found.hwnd === detectedGame.hwnd);
    if (same) return;
    if (!found) {
        detectedGame = null;
    } else {
        let icon = null;
        try { if (found.path) icon = (await app.getFileIcon(found.path, { size: 'normal' })).toDataURL(); } catch (e) { /* sem ícone */ }
        detectedGame = { pid: found.pid, hwnd: found.hwnd, name: found.displayName, exe: found.name, icon };
    }
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('game-detected', detectedGame);
}

function startGameScanner() {
    if (process.platform !== 'win32' || gameScanner) return;
    const scriptPath = app.isPackaged
        ? path.join(process.resourcesPath, 'app.asar.unpacked', 'native', 'detect-games.ps1')
        : path.join(__dirname, 'native', 'detect-games.ps1');
    gameScanner = spawn('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-IntervalSeconds', String(GAME_SCAN_INTERVAL_SECONDS)],
        { windowsHide: true });
    // Prioridade baixa: não pode disputar CPU com o jogo
    try { os.setPriority(gameScanner.pid, os.constants.priority.PRIORITY_LOW); } catch (e) { /* ignora */ }
    let buffer = '';
    gameScanner.stdout.setEncoding('utf8');
    gameScanner.stdout.on('data', (data) => {
        buffer += data;
        let newline;
        while ((newline = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, newline).trim();
            buffer = buffer.slice(newline + 1);
            if (!line) continue;
            try {
                const parsed = JSON.parse(line);
                setDetectedGame(pickGame(Array.isArray(parsed) ? parsed : [parsed]));
            } catch (e) { /* linha quebrada -- a próxima vem em alguns segundos */ }
        }
    });
    gameScanner.on('exit', () => { gameScanner = null; });
}

function stopGameScanner() {
    if (gameScanner) { try { gameScanner.kill(); } catch (e) { /* ignora */ } gameScanner = null; }
}

ipcMain.handle('get-detected-game', () => detectedGame);

// ==========================================
// PRIORIDADE DE GPU DURANTE A TRANSMISSÃO (igual ao Discord)
// Com o jogo usando ~100% da placa, a captura ficava no fim da fila e quase
// não recebia quadro: Path of Exile 2 numa RX 6750 XT chegava a ~2 fps. O
// Discord usa a mesma chamada do Windows (D3DKMTSetProcessSchedulingPriorityClass).
// Com ela: ~30-40 fps capturando a janela, ~58 capturando a tela inteira.
// 'Browser' é quem captura a tela, 'GPU' é quem processa/codifica o vídeo.
// Só vale enquanto transmite; ao parar volta ao normal.
// ==========================================
const GPU_PRIORITY_NORMAL = 2;
const GPU_PRIORITY_REALTIME = 5;
let gpuPriorityQueue = Promise.resolve(); // em fila: parar e transmitir de novo logo em seguida não pode terminar fora de ordem

function applyGpuPriority(priority) {
    return new Promise((resolve) => {
        const pids = app.getAppMetrics().filter(m => m.type === 'Browser' || m.type === 'GPU').map(m => m.pid);
        const scriptPath = app.isPackaged
            ? path.join(process.resourcesPath, 'app.asar.unpacked', 'native', 'gpu-priority.ps1')
            : path.join(__dirname, 'native', 'gpu-priority.ps1');
        execFile(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', scriptPath, '-Pids', pids.join(','), '-Class', String(priority)],
            { timeout: 8000, windowsHide: true },
            (err, stdout) => {
                if (err) { console.error('Falha ao ajustar a prioridade de GPU:', err); resolve(null); return; }
                // A menor classe que ficou valendo entre os processos
                const classes = stdout.trim().split(/\r?\n/).map(line => Number(line.split('=')[1]));
                resolve(Math.min(...classes));
            }
        );
    });
}

ipcMain.handle('set-capture-priority', (event, active) => {
    if (process.platform !== 'win32') return null;
    gpuPriorityQueue = gpuPriorityQueue.then(() => applyGpuPriority(active === true ? GPU_PRIORITY_REALTIME : GPU_PRIORITY_NORMAL));
    return gpuPriorityQueue;
});

ipcMain.handle('resolve-window-pid', async (event, sourceId) => {
    if (process.platform !== 'win32') return null;
    const hwnd = extractHwndFromSourceId(sourceId);
    if (hwnd === null) return null; // não é uma fonte de janela (ex: "Tela Cheia")
    return resolvePidFromHwnd(hwnd);
});

ipcMain.handle('start-app-audio-capture', (event, pid) => {
    if (process.platform !== 'win32') return false;
    try {
        stopAppAudioCaptureInternal();
        const loopback = require('loopback-capture');
        activeCapture = new loopback.LoopbackCapture();
        activeCapture.start(pid, true, (chunk) => {
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('app-audio-chunk', chunk);
            }
        });
        return true;
    } catch (e) {
        console.error('Falha ao iniciar captura de áudio por app:', e);
        activeCapture = null;
        return false;
    }
});

function stopAppAudioCaptureInternal() {
    if (activeCapture) {
        try { activeCapture.stop(); } catch (e) { /* ignora */ }
        activeCapture = null;
    }
}

ipcMain.on('stop-app-audio-capture', () => {
    stopAppAudioCaptureInternal();
});

// Captura de áudio do sistema inteiro (WASAPI loopback clássico, sem PID) —
// usada quando a fonte compartilhada é "Tela Cheia" e não uma janela
// específica, então não tem um processo único pra filtrar. É o mesmo
// caminho nativo que resolve a instabilidade da API antiga do Chromium
// (chromeMediaSource: 'desktop' pra áudio), só que sem filtro de processo.
ipcMain.handle('start-system-audio-capture', () => {
    if (process.platform !== 'win32') return false;
    try {
        stopAppAudioCaptureInternal();
        const loopback = require('loopback-capture');
        activeCapture = new loopback.LoopbackCapture();
        activeCapture.startSystemAudio((chunk) => {
            if (mainWindow && !mainWindow.isDestroyed()) {
                mainWindow.webContents.send('app-audio-chunk', chunk);
            }
        });
        return true;
    } catch (e) {
        console.error('Falha ao iniciar captura de áudio do sistema:', e);
        activeCapture = null;
        return false;
    }
});
