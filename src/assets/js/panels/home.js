/**
 * @author Luuxis
 * Licensed under CC BY-NC 4.0
 * https://creativecommons.org/licenses/by-nc/4.0/
 *
 * Edited by CentralCorp Team
 */
"use strict";

import { logger, database, changePanel, t } from "../utils.js";
import gameConsole from "../utils/gameConsole.js";
import downloadManager from "../utils/downloadManager.js";
const { Launch, Status } = require("minecraft-java-core-azbetter");
const { ipcRenderer, shell } = require("electron");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const launch = new Launch();
const pkg = window.pkgInfo || {
    preductname: 'Lumine.li',
    version: '4.0.17',
    settings: 'https://lumine.li',
    env: 'azuriom',
    repository: {
        type: 'git',
        url: 'git+https://github.com/TheWzer/Launcher.git'
    }
};

// Helper функция для получения актуального URL
function getSettingsUrl() {
    return pkg.user ? `${pkg.settings}/${pkg.user}` : pkg.settings;
}

// Функция для получения безопасного пути без кириллицы
function getSafeDataDirectory() {
    if (process.platform === 'win32') {
        // Для Windows используем C:\ProgramData вместо %APPDATA% если есть кириллица
        const appData = process.env.APPDATA || '';
        const hasCyrillic = /[а-яА-ЯёЁ]/.test(appData);

        if (hasCyrillic) {
            // Используем C:\ProgramData\lumine-launcher (доступен для всех пользователей)
            const safePath = path.join('C:', 'ProgramData', pkg.dataDirectory || 'lumine-launcher');
            console.log(`[SafePath] Detected Cyrillic in path, using safe path: ${safePath}`);
            return safePath;
        }
        return appData;
    } else if (process.platform === 'darwin') {
        return `${process.env.HOME}/Library/Application Support`;
    } else {
        return process.env.HOME;
    }
}

const dataDirectory = getSafeDataDirectory();

// Класс валидатора защиты файлов
class FileProtectionValidator {
    constructor(fileProtection, gamePath) {
        this.fileProtection = fileProtection;
        this.gamePath = gamePath;
    }

    calculateFileHash(filePath) {
        if (!fs.existsSync(filePath)) return null;
        const fileBuffer = fs.readFileSync(filePath);
        const hashSum = crypto.createHash('sha1');
        hashSum.update(fileBuffer);
        return hashSum.digest('hex');
    }

    getFilesInDirectory(dirPath, baseDir = dirPath) {
        const files = [];
        if (!fs.existsSync(dirPath)) return files;
        const items = fs.readdirSync(dirPath);
        for (const item of items) {
            const fullPath = path.join(dirPath, item);
            const relativePath = path.relative(baseDir, fullPath).replace(/\\/g, '/');
            if (fs.statSync(fullPath).isDirectory()) {
                files.push(...this.getFilesInDirectory(fullPath, baseDir));
            } else {
                files.push(relativePath);
            }
        }
        return files;
    }

    async validateProtectedFolder(marker, serverFiles) {
        const folderPath = path.join(this.gamePath, marker.path);
        console.log(`[FileProtection] Проверка папки: ${marker.path}`);

        if (marker.soft_verify) {
            console.log(`[FileProtection] Папка ${marker.path} использует мягкую проверку, пропускаем`);
            return { valid: true, violations: [] };
        }

        const violations = [];
        const localFiles = this.getFilesInDirectory(folderPath);
        const serverFolderFiles = serverFiles.filter(f => {
            const normalized = f.path.replace(/\\/g, '/');
            return normalized.startsWith(marker.path);
        });

        const serverFilesMap = new Map();
        for (const file of serverFolderFiles) {
            const relativePath = file.path.replace(marker.path, '').replace(/^\/+/, '');
            serverFilesMap.set(relativePath, file);
        }

        for (const localFile of localFiles) {
            const serverFile = serverFilesMap.get(localFile);
            if (!serverFile) {
                violations.push({
                    type: 'extra_file',
                    path: path.join(marker.path, localFile),
                    message: `Обнаружен лишний файл: ${localFile}`
                });
                const fullPath = path.join(folderPath, localFile);
                try {
                    fs.unlinkSync(fullPath);
                    console.log(`[FileProtection] Удален лишний файл: ${localFile}`);
                } catch (err) {
                    console.error(`[FileProtection] Ошибка удаления файла ${localFile}:`, err);
                }
            } else {
                const fullPath = path.join(folderPath, localFile);
                const localHash = this.calculateFileHash(fullPath);
                if (localHash && localHash !== serverFile.hash) {
                    violations.push({
                        type: 'hash_mismatch',
                        path: path.join(marker.path, localFile),
                        message: `Несовпадение хеша файла: ${localFile}`,
                        localHash,
                        serverHash: serverFile.hash
                    });
                    console.log(`[FileProtection] Обнаружено несовпадение хеша: ${localFile}`);
                }
            }
        }

        return { valid: violations.length === 0, violations, marker };
    }

    async validateAll(serverFiles) {
        if (!this.fileProtection) {
            console.log('[FileProtection] Модуль защиты не загружен');
            return { valid: true, violations: [] };
        }

        const allViolations = [];
        const strictViolations = [];
        const crashMarkers = [];
        const folderMarkers = this.fileProtection.markedFiles.filter(m => m.is_folder);

        console.log(`[FileProtection] Проверка ${folderMarkers.length} защищенных папок`);

        for (const marker of folderMarkers) {
            const result = await this.validateProtectedFolder(marker, serverFiles);
            if (!result.valid) {
                allViolations.push(...result.violations);
                if (!marker.soft_verify) {
                    strictViolations.push(...result.violations);
                    if (marker.type === 'strict' || marker.type === 'crash_on_change') {
                        crashMarkers.push({ path: marker.path, violations: result.violations });
                    }
                }
            }
        }

        const hasStrictViolations = strictViolations.length > 0;
        const hasCrashMarkers = crashMarkers.length > 0;

        if (hasCrashMarkers) {
            await this.writeViolationsFile(crashMarkers);
        } else {
            await this.clearViolationsFile();
        }

        return {
            valid: !hasStrictViolations,
            allViolations,
            strictViolations,
            crashMarkers,
            needsRedownload: hasStrictViolations
        };
    }

    async writeViolationsFile(crashMarkers) {
        const violationsFilePath = path.join(this.gamePath, 'launcher_config', 'file_violations.json');
        const launcherConfigDir = path.join(this.gamePath, 'launcher_config');
        if (!fs.existsSync(launcherConfigDir)) {
            fs.mkdirSync(launcherConfigDir, { recursive: true });
        }
        const violationsData = {
            timestamp: new Date().toISOString(),
            violations: crashMarkers,
            message: 'Обнаружены изменения в защищенных файлах. Игра будет остановлена.'
        };
        fs.writeFileSync(violationsFilePath, JSON.stringify(violationsData, null, 2));
        console.log(`[FileProtection] Файл нарушений создан: ${violationsFilePath}`);
    }

    async clearViolationsFile() {
        const violationsFilePath = path.join(this.gamePath, 'launcher_config', 'file_violations.json');
        if (fs.existsSync(violationsFilePath)) {
            fs.unlinkSync(violationsFilePath);
            console.log('[FileProtection] Файл нарушений удален');
        }
    }
}
const MONTHS = [
  "janvier",
  "février",
  "mars",
  "avril",
  "mai",
  "juin",
  "juillet",
  "août",
  "septembre",
  "octobre",
  "novembre",
  "décembre",
];

class Home {
  static id = "home";

  async init(config, news) {
    console.log('[Home.init] Starting initialization...');
    this.database = await new database().init();
    this.config = config;
    this.news = await news;
    this.servers = config.servers || [];
    this.currentServer = null;

    console.log("Servers loaded:", this.servers);

    this.setStaticTexts();
    console.log('[Home.init] About to call initServerSelector');
    await this.initServerSelector();
    console.log('[Home.init] initServerSelector completed');

    this.initNews();
    console.log('[Home.init] initNews completed');

    this.initLaunch();
    console.log('[Home.init] initLaunch completed');

    this.initStatusServer();
    console.log('[Home.init] initStatusServer completed');

    this.initBtn();
    console.log('[Home.init] initBtn completed');

    this.initAdvert();
    console.log('[Home.init] initAdvert completed');

    this.verifyModsBeforeLaunch();
    console.log('[Home.init] verifyModsBeforeLaunch completed');

    this.initSidebarToggle();
    console.log('[Home.init] initSidebarToggle completed');

    // Проверяем, есть ли временный аккаунт (только что авторизовались)
    // Если есть - используем его напрямую, иначе читаем из базы
    if (window.temporaryAccount) {
      console.log('[Home.init] Using temporaryAccount:', window.temporaryAccount);
      await this.updatePlayerInfo(window.temporaryAccount);
      // НЕ видаляємо одразу - settings.js може ще не встигнути завантажитися
      // Відкладаємо видалення на 500мс
      setTimeout(() => {
        console.log('[Home.init] Clearing temporaryAccount after delay');
        delete window.temporaryAccount;
      }, 500);
    } else {
      console.log('[Home.init] No temporaryAccount, loading from database');
      await this.updatePlayerInfo();
    }

    console.log('[Home.init] ✓ INITIALIZATION COMPLETE');

    // Принудительно скрываем прелоадер после инициализации
    const preloader = document.querySelector(".preload-content");
    if (preloader) {
      console.log('[Home.init] Hiding preloader manually');
      console.log('[Home.init] Preloader current display:', preloader.style.display);
      console.log('[Home.init] Preloader current visibility:', window.getComputedStyle(preloader).display);

      // Сразу скрываем без анимации
      preloader.style.display = "none";
      preloader.style.visibility = "hidden";
      preloader.style.pointerEvents = "none";

      console.log('[Home.init] Preloader hidden');
    } else {
      console.log('[Home.init] Preloader element not found!');
    }
  }

  setStaticTexts() {
    // Статичні тексти видалено, оскільки відео блок більше не використовується
  }

  async initServerSelector() {
    const serversList = document.getElementById("servers-list");
    console.log("initServerSelector called");
    console.log("Servers list element:", serversList);
    console.log("Available servers:", this.servers);

    if (!serversList) {
      console.error("Servers list element not found!");
      return;
    }

    if (!this.servers || this.servers.length === 0) {
      console.warn("No servers available");
      serversList.innerHTML = '<div class="no-servers">Нет доступных серверов</div>';
      return;
    }

    // Получаем текущий выбранный сервер из БД или используем сервер по умолчанию
    const savedServer = await this.database.get("1234", "server-selected");
    let selectedServerId = savedServer?.value?.serverId;
    console.log("Saved server ID:", selectedServerId);

    // Если нет сохраненного сервера, ищем сервер по умолчанию
    if (!selectedServerId && this.servers.length > 0) {
      const defaultServer = this.servers.find(s => s.is_default);
      selectedServerId = defaultServer ? defaultServer.id : this.servers[0].id;
      console.log("Using default/first server:", selectedServerId);
    }

    // Создаем карточки серверов
    serversList.innerHTML = '';
    this.servers.forEach(server => {
      const serverCard = this.createServerCard(server, server.id === selectedServerId);
      serversList.appendChild(serverCard);
    });
    console.log("Server cards created:", this.servers.length);

    // Устанавливаем текущий сервер ПЕРЕД проверкой статуса
    this.currentServer = this.servers.find(s => s.id === selectedServerId);
    if (this.currentServer) {
      console.log("Current server set to:", this.currentServer.name);
      this.config.status = {
        nameServer: this.currentServer.name,
        ip: this.currentServer.ip,
        port: this.currentServer.port
      };
      this.config.server_icon = this.currentServer.icon;

      // Применяем версию игры и лоадер выбранного сервера
      this.config.game_version = this.currentServer.game_version || this.config.game_version;
      this.config.loader = {
        type: this.currentServer.loader_type || this.config.loader.type,
        build: this.currentServer.loader_build || this.config.loader.build,
        enable: this.currentServer.loader_enable !== undefined ? this.currentServer.loader_enable : this.config.loader.enable
      };

      console.log("Using game version:", this.config.game_version);
      console.log("Using loader:", this.config.loader);
    }

    // Проверяем статус всех серверов АСИНХРОННО (не ждем завершения)
    console.log("Starting async server status checks...");
    this.servers.forEach(server => {
      this.checkServerStatus(server).catch(err => {
        console.error(`Failed to check status for ${server.name}:`, err);
      });
    });
    console.log("Server selector initialization complete");
  }

  createServerCard(server, isSelected) {
    const card = document.createElement("div");
    card.classList.add("server");
    if (isSelected) card.classList.add("sel");
    card.dataset.serverId = server.id;
    card.setAttribute("role", "button");
    card.setAttribute("tabindex", "0");

    // Определяем описание сервера
    const serverDesc = server.description || server.name;

    const serverIcon = server.icon
      ? `<img src="${server.icon}" alt="" class="server-icon-image">`
      : '<svg class="ico"><use href="#i-cube"/></svg>';

    card.innerHTML = `
      <div class="server-icon">${serverIcon}</div>
      <div class="server-text">
        <b>${server.name}</b>
        <span class="server-desc">${serverDesc}</span>
      </div>
      <div class="server-online" data-server-id="${server.id}">
        <span class="dot"></span><span class="server-online-count">0</span>
      </div>
    `;

    // Обработчик клика на карточку
    card.addEventListener("click", async () => {
      await this.selectServerCard(server.id);
    });

    return card;
  }

  async selectServerCard(serverId) {
    // Убираем выделение со всех карточек
    document.querySelectorAll(".server").forEach(card => {
      card.classList.remove("sel");
    });

    // Выделяем выбранную карточку
    const selectedCard = document.querySelector(`.server[data-server-id="${serverId}"]`);
    if (selectedCard) {
      selectedCard.classList.add("sel");
    }

    // Меняем сервер
    await this.changeServer(serverId);
  }

  async checkServerStatus(server) {
    const onlineContainer = document.querySelector(`.server-online[data-server-id="${server.id}"]`);

    if (!onlineContainer) {
      console.error("Server status elements not found for server:", server.id);
      return;
    }

    const onlineCount = onlineContainer.querySelector('.server-online-count');
    const address = server.port ? `${server.ip}:${server.port}` : server.ip;
    console.log(`Checking status for ${server.name} (${address})...`);

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);

      const startedAt = performance.now();
      const response = await fetch(
        `https://api.mcsrvstat.us/3/${encodeURIComponent(address)}`,
        { signal: controller.signal }
      );
      const ping = Math.round(performance.now() - startedAt);

      clearTimeout(timeout);

      if (!response.ok) {
        console.log(`Server ${server.name} API response not OK:`, response.status);
        this.setServerOffline(onlineContainer, onlineCount, server);
        this.updateTotalOnline();
        this.updateStatusPanel();
        return;
      }

      const data = await response.json();
      console.log(`Server ${server.name} API response:`, data);

      if (data.online) {
        const onlinePlayers = data.players?.online ?? 0;
        const maxPlayers = data.players?.max ?? 500;
        this.setServerOnline(onlineContainer, onlineCount, server, onlinePlayers, maxPlayers, data.version, ping);
      } else {
        this.setServerOffline(onlineContainer, onlineCount, server);
      }

      this.updateTotalOnline();
      this.updateStatusPanel();
    } catch (e) {
      console.error(`Error checking server ${server.name}:`, e.message || e);
      this.setServerOffline(onlineContainer, onlineCount, server);
      this.updateTotalOnline();
      this.updateStatusPanel();
    }
  }

  setServerOnline(onlineContainer, onlineCount, server, players, maxPlayers = 500, version = '', ping = null) {
    onlineContainer.classList.remove("off");
    onlineCount.textContent = players;
    server.onlinePlayers = players;
    server.maxPlayers = maxPlayers;
    server.version = version || '—';
    server.ping = ping;
  }

  setServerOffline(onlineContainer, onlineCount, server) {
    onlineContainer.classList.add("off");
    onlineCount.textContent = "0";
    server.onlinePlayers = 0;
    server.maxPlayers = 500;
    server.version = '—';
    server.ping = null;
  }

  updateTotalOnline() {
    const totalOnline = this.servers.reduce((sum, server) => {
      return sum + (server.onlinePlayers || 0);
    }, 0);

    const totalOnlineEl = document.getElementById('total-online');
    if (totalOnlineEl) {
      totalOnlineEl.textContent = totalOnline;
    }
  }

  updateStatusPanel() {
    if (!this.currentServer) return;

    const statusOnline = document.getElementById('status-online');
    const capacityValue = document.getElementById('server-capacity-value');
    const capacityFill = document.getElementById('server-capacity-fill');
    const serverVersion = document.getElementById('server-version');
    const serverPing = document.getElementById('server-ping');

    const online = this.currentServer.onlinePlayers || 0;
    const max = this.currentServer.maxPlayers || 500;
    const capacity = Math.min(100, Math.max(0, (online / max) * 100));

    if (statusOnline) {
      statusOnline.innerHTML = `${online}<small> / ${max}</small>`;
    }

    if (capacityValue) capacityValue.textContent = `${Math.round(capacity)}%`;
    if (capacityFill) capacityFill.style.width = `${capacity}%`;
    if (serverVersion) serverVersion.textContent = this.currentServer.version || '—';
    if (serverPing) serverPing.textContent = this.currentServer.ping == null ? '—' : `${this.currentServer.ping} ms`;
  }

  async changeServer(serverId) {
    const server = this.servers.find(s => s.id === serverId);
    if (!server) return;

    this.currentServer = server;

    // Обновляем конфигурацию
    this.config.status = {
      nameServer: server.name,
      ip: server.ip,
      port: server.port
    };
    this.config.server_icon = server.icon;

    // Обновляем hero-name
    const heroName = document.querySelector('.hero-name');
    if (heroName) {
      heroName.textContent = server.name;
    }

    // Обновляем статистику в status panel
    this.updateStatusPanel();

    // Обновляем версию игры и лоадер для выбранного сервера
    this.config.game_version = server.game_version || this.config.game_version;
    this.config.loader = {
      type: server.loader_type || this.config.loader.type,
      build: server.loader_build || this.config.loader.build,
      enable: server.loader_enable !== undefined ? server.loader_enable : this.config.loader.enable
    };

    console.log("Server changed:", server.name);
    console.log("New game version:", this.config.game_version);
    console.log("New loader:", this.config.loader);

    // Загружаем информацию о защите файлов для этого сервера
    if (window.FileProtection) {
      const baseUrl = getSettingsUrl().endsWith('/') ? getSettingsUrl() : `${getSettingsUrl()}/`;
      this.fileProtection = new window.FileProtection(baseUrl);
      await this.fileProtection.load(server.id);

      const stats = this.fileProtection.getStats();
      console.log('[FileProtection] Protection loaded:', stats);
    } else {
      console.warn('[FileProtection] Module not loaded');
    }

    // Сохраняем выбор в БД
    await this.database.update(
      { uuid: "1234", serverId: server.id },
      "server-selected"
    );
  }

  async initNews() {
    const newsContainer = document.querySelector(".news-list");
    if (this.news) {
      if (!this.news.length) {
        this.createNewsBlock(
          newsContainer,
          t("no_news_available"),
          t("news_follow_here"),
        );
      } else {
        for (const newsItem of this.news) {
          const date = await this.getDate(newsItem.publish_date);
          this.createNewsBlock(
            newsContainer,
            newsItem.title,
            newsItem.content,
            newsItem.author,
            date,
            newsItem.image,
          );
        }
      }
    } else {
      this.createNewsBlock(
        newsContainer,
        t("error_contacting_server"),
        t("error_contacting_server"),
      );
    }
  }

  createNewsBlock(
    container,
    title,
    content,
    author = "",
    date = {},
    image = null,
    likes = 0,
  ) {
    const newsItem = document.createElement("div");
    newsItem.classList.add("news-item");

    // Видаляємо HTML теги з контенту
    const tempDiv = document.createElement('div');
    tempDiv.innerHTML = content;
    let textContent = tempDiv.textContent || tempDiv.innerText || '';

    // Обрізаємо контент до 120 символів
    if (textContent.length > 120) {
      textContent = textContent.substring(0, 117).trim() + '...';
    }

    // Обрізаємо заголовок до 60 символів
    let truncatedTitle = title;
    if (truncatedTitle.length > 60) {
      truncatedTitle = truncatedTitle.substring(0, 57).trim() + '...';
    }

    // Форматуємо дату
    const dateString = date.day ? `${date.day} ${date.month}` : '';

    newsItem.innerHTML = `
      <div class="news-date">${dateString}</div>
      <div class="news-body">
        <b>${truncatedTitle}</b>
        <span>${textContent}</span>
      </div>
    `;

    container.appendChild(newsItem);
  }

  async getAppearanceSettings() {
    const db = await new database().init();
    const record = await db.get('1234', 'appearance');
    return record?.value || { tray: false };
  }

  async initLaunch() {
    window.cancelCurrentLaunch = () => {
      launch.cancel?.();
      const loadLeft = document.querySelector('.load-left');
      if (loadLeft) loadLeft.classList.remove('game-started');
      const progressCard = document.getElementById('loading-progress-card');
      if (progressCard) progressCard.style.display = '';
      const cancelBtn = document.getElementById('loading-cancel-btn');
      if (cancelBtn) cancelBtn.style.display = '';
      const playBtn = document.querySelector(".play-btn");
      const progressBar = document.getElementById("loading-progress-fill");
      const info = document.getElementById("loading-status-sub");
      if (playBtn) playBtn.style.display = "inline-flex";
      if (progressBar) progressBar.style.width = "0%";
      if (info) info.textContent = "Загрузка отменена";
      changePanel("home");
    };

    window.killCurrentGame = () => {
      launch.cancel?.();
      if (launch.child && typeof launch.child.kill === 'function') {
        launch.child.kill();
      }
      const loadLeft = document.querySelector('.load-left');
      if (loadLeft) loadLeft.classList.remove('game-started');
      const progressCard = document.getElementById('loading-progress-card');
      if (progressCard) progressCard.style.display = '';
      const cancelBtn = document.getElementById('loading-cancel-btn');
      if (cancelBtn) cancelBtn.style.display = '';
      const playBtn = document.querySelector(".play-btn");
      if (playBtn) playBtn.style.display = "inline-flex";
      changePanel("home");
      gameConsole.addConsoleLine('Игра принудительно остановлена пользователем', 'warn');
    };

    const killGameBtn = document.getElementById('kill-game-btn');
    if (killGameBtn) {
      killGameBtn.onclick = (e) => {
        e.preventDefault();
        window.killCurrentGame();
      };
    }

    const uploadLogBtn = document.getElementById('upload-log-btn');
    if (uploadLogBtn) {
      uploadLogBtn.onclick = async (e) => {
        e.preventDefault();
        const consoleOutputEl = document.getElementById('loading-console-output') || document.getElementById('console-output');
        const logText = consoleOutputEl ? consoleOutputEl.innerText : '';
        if (!logText.trim()) {
          gameConsole.addConsoleLine('Консоль пуста, нечего загружать', 'warn');
          return;
        }
        try {
          uploadLogBtn.textContent = 'Загрузка...';
          const response = await fetch('https://api.mclo.gs/1/log', {
            method: 'POST',
            body: new URLSearchParams({ content: logText })
          });
          const data = await response.json();
          if (data.success && data.url) {
            navigator.clipboard.writeText(data.url);
            gameConsole.addConsoleLine(`Лог успешно загружен в mclogs: ${data.url} (скопировано в буфер) ✓`, 'success');
            uploadLogBtn.textContent = 'Ссылка скопирована!';
            setTimeout(() => { uploadLogBtn.innerHTML = 'Загрузить в mclogs'; }, 3000);
          } else {
            throw new Error(data.error || 'Unknown error');
          }
        } catch (err) {
          console.error('Failed to upload log to mclogs:', err);
          gameConsole.addConsoleLine(`Ошибка загрузки лога в mclogs: ${err.message}`, 'error');
          uploadLogBtn.textContent = 'Ошибка';
          setTimeout(() => { uploadLogBtn.innerHTML = 'Загрузить в mclogs'; }, 3000);
        }
      };
    }

    const consoleOutEl = document.getElementById('loading-console-output') || document.getElementById('console-output');
    if (consoleOutEl && !consoleOutEl.dataset.copyBound) {
      consoleOutEl.dataset.copyBound = 'true';
      consoleOutEl.addEventListener('contextmenu', (e) => {
        e.preventDefault();
        const selectedText = window.getSelection().toString();
        const textToCopy = selectedText || consoleOutEl.innerText;
        navigator.clipboard.writeText(textToCopy).then(() => {
          gameConsole.addConsoleLine('Лог скопирован в буфер обмена ✓', 'success');
        }).catch(err => {
          console.error('Failed to copy console text:', err);
        });
      });
    }

    document.querySelector(".play-btn").addEventListener("click", async () => {
      console.log('[Launch] Play button clicked');
      await this.verifyModsBeforeLaunch();
      console.log('[Launch] Getting launch options...');
      const opts = await this.getLaunchOptions();
      console.log('[Launch] Launch options:', opts);

      const playBtn = document.querySelector(".play-btn");
      const info = document.getElementById("loading-status-sub");
      const progressBar = document.getElementById("loading-progress-fill");
      const loadingServer = document.getElementById("load-server");

      changePanel("loading");
      gameConsole.clearConsole();
      if (loadingServer && this.currentServer) {
        loadingServer.textContent = this.currentServer.name;
      }

      playBtn.style.display = "none";

      const appearance = await this.getAppearanceSettings();
      if (appearance.tray) {
        ipcRenderer.send('main-window-enable-tray');
      }

      const launcherSettings = (await this.database.get("1234", "launcher"))
        .value;
      this.setupLaunchListeners(
        launch,
        info,
        progressBar,
        playBtn,
        launcherSettings,
        opts, // Передаем опции для проверки защищенных файлов
      );

      console.log('[Launch] Starting minecraft-java-core Launch...');
      try {
        await launch.Launch(opts);
        console.log('[Launch] Launch called, waiting for events...');
      } catch (error) {
        console.error('[Launch Error] Launch promise rejected:', error);
        gameConsole.addConsoleLine(`Ошибка запуска: ${error}`, 'error');
        info.textContent = 'Ошибка запуска';
        playBtn.style.display = "inline-flex";
        progressBar.style.width = "0%";
      }
    });
  }

  async getLaunchOptions() {
    // Сначала получаем путь к игре, чтобы передать его в getBaseUrl
    const serverName = this.currentServer
      ? this.currentServer.name.replace(/[<>:"/\\|?*\s]/g, '_')
      : 'default';
    const gameDirectory = `${dataDirectory}/${process.platform == "darwin" ? this.config.dataDirectory : `.${this.config.dataDirectory}`}`;
    const serverGamePath = `${gameDirectory}/${serverName}`;

    console.log('[Path Debug] dataDirectory:', dataDirectory);
    console.log('[Path Debug] config.dataDirectory:', this.config.dataDirectory);
    console.log('[Path Debug] gameDirectory:', gameDirectory);
    console.log('[Path Debug] serverName:', serverName);
    console.log('[Path Debug] serverGamePath:', serverGamePath);

    // Проверяем доступность сервера файлов
    let urlpkg = this.getBaseUrl(serverGamePath);
    console.log('[Launch] Testing server availability:', urlpkg);

    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), 3000);
      const response = await fetch(urlpkg, {
        method: 'HEAD',
        signal: controller.signal
      });
      clearTimeout(timeout);
      console.log('[Launch] Server is accessible:', response.ok);
    } catch (error) {
      console.warn('[Launch] Server not accessible, may cause issues:', error.message);
      // Продолжаем, но minecraft-java-core может зависнуть
    }

    const uuid = (await this.database.get("1234", "accounts-selected")).value;
    const account = (await this.database.get(uuid.selected, "accounts")).value;
    const ram = (await this.database.get("1234", "ram")).value;
    const javaPath = (await this.database.get("1234", "java-path")).value;
    const javaArgs = (await this.database.get("1234", "java-args")).value;
    const resolution = (await this.database.get("1234", "screen")).value;
    const launcherSettings = (await this.database.get("1234", "launcher"))
      .value;

    const screen =
      resolution.screen.width === "<auto>"
        ? false
        : { width: resolution.screen.width, height: resolution.screen.height };

    // Используем сохраненный путь Java из БД или null для автозагрузки Java 17
    console.log("Java path from DB:", javaPath);
    let javaConfig = {
      path: javaPath?.path || null,
      version: "17",
      type: 'jre'
    };
    console.log("Java config:", javaConfig);

    // Формируем правильный формат build для Forge: {minecraft_version}-{forge_build}
    let loaderBuild = this.config.loader.build;
    if (this.config.loader.type === 'forge' && loaderBuild && !loaderBuild.includes('-')) {
      // Если build не содержит дефис, значит это просто номер версии без префикса minecraft версии
      loaderBuild = `${this.config.game_version}-${loaderBuild}`;
    }
    console.log("Loader build resolved:", loaderBuild);

    // Путь к authlib-injector.jar в корне директории клиента сервера
    const authlibPath = path.join(serverGamePath, 'authlib-injector.jar');
    // Нормализуем путь для Windows - заменяем обратные слэши на прямые для JVM
    const authlibPathNormalized = authlibPath.replace(/\\/g, '/');
    const authlibUrl = 'https://lumine.li/api/apiextender/authlib';
    const authlibDownloadUrl = 'https://github.com/yushijinhun/authlib-injector/releases/download/v1.2.5/authlib-injector-1.2.5.jar';

    // Создаем директорию сервера если ее нет
    if (!fs.existsSync(serverGamePath)) {
      console.log('Creating server directory:', serverGamePath);
      fs.mkdirSync(serverGamePath, { recursive: true });
    }

    // Скачиваем authlib-injector.jar если его нет
    if (!fs.existsSync(authlibPath)) {
      console.log('Downloading authlib-injector.jar...');
      try {
        const https = require('https');
        const file = fs.createWriteStream(authlibPath);

        await new Promise((resolve, reject) => {
          https.get(authlibDownloadUrl, (response) => {
            response.pipe(file);
            file.on('finish', () => {
              file.close();
              console.log('authlib-injector.jar downloaded successfully');
              resolve();
            });
          }).on('error', (err) => {
            fs.unlink(authlibPath, () => {});
            console.error('Error downloading authlib-injector:', err);
            reject(err);
          });
        });
      } catch (err) {
        console.error('Failed to download authlib-injector.jar:', err);
      }
    } else {
      console.log('authlib-injector.jar already exists');
    }

    // JVM аргументы для Authlib Injector
    const jvmArgs = [];

    // Определяем путь к natives в зависимости от платформы и архитектуры
    const nativesPath = path.join(serverGamePath, 'natives');
    let platformNatives = '';

    if (process.platform === 'win32') {
      platformNatives = path.join(nativesPath, 'windows');
    } else if (process.platform === 'darwin') {
      // macOS может быть arm64 или x86_64
      const macArch = process.arch === 'arm64' ? 'arm64' : 'x86-64';
      platformNatives = path.join(nativesPath, 'macos', macArch);
    } else if (process.platform === 'linux') {
      // Linux может быть arm32, arm64 или x86-64
      let linuxArch = 'x86-64';
      if (process.arch === 'arm') {
        linuxArch = 'arm32';
      } else if (process.arch === 'arm64') {
        linuxArch = 'arm64';
      }
      platformNatives = path.join(nativesPath, 'linux', linuxArch);
    }

    console.log('[Natives Debug] Platform:', process.platform);
    console.log('[Natives Debug] Architecture:', process.arch);
    console.log('[Natives Debug] Natives path:', platformNatives);

    // Проверяем есть ли файлы в natives ДО создания папки
    let hasNatives = false;
    if (platformNatives && fs.existsSync(platformNatives)) {
      const nativesFiles = fs.readdirSync(platformNatives);
      console.log('[Natives Debug] Natives folder exists, files count:', nativesFiles.length);
      console.log('[Natives Debug] Files:', nativesFiles);
      hasNatives = nativesFiles.length > 0;
    } else {
      console.log('[Natives Debug] Natives folder does NOT exist yet');
    }

    // Создаем директорию natives если её нет (для будущей загрузки с сервера)
    if (platformNatives && !fs.existsSync(platformNatives)) {
      console.log('[Natives Debug] Creating natives directory:', platformNatives);
      fs.mkdirSync(platformNatives, { recursive: true });
    }

    // Добавляем путь к нативным библиотекам ТОЛЬКО если там УЖЕ есть файлы
    console.log('[Natives Debug] hasNatives:', hasNatives);
    if (hasNatives) {
      const nativesPathNormalized = platformNatives.replace(/\\/g, '/');
      jvmArgs.push(`-Djava.library.path=${nativesPathNormalized}`);
      console.log('Natives path set:', nativesPathNormalized);
    } else {
      console.log('No natives files found, minecraft-java-core will download natives automatically');
    }

    // Добавляем authlib-injector только если файл существует
    if (fs.existsSync(authlibPath)) {
      jvmArgs.push(
        `-javaagent:${authlibPathNormalized}=${authlibUrl}`,
        '-Dauthlibinjector.side=client',
        '-Dauthlibinjector.mojang.strict=false'
      );
      console.log('Authlib Injector enabled:', authlibPathNormalized);
    } else {
      console.warn('authlib-injector.jar not found, skipping Authlib Injector integration');
    }

    // Добавляем пользовательские JVM аргументы если они есть
    if (javaArgs && javaArgs.args && javaArgs.args.length > 0) {
      jvmArgs.push(...javaArgs.args);
    }

    // Получаем список папок с soft_verify для добавления в ignored
    const softVerifyPaths = this.fileProtection
      ? this.fileProtection.getSoftVerifyPaths()
      : [];

    console.log('[FileProtection] Папки с soft_verify (будут исключены из проверки):', softVerifyPaths);

    return {
      url: urlpkg,
      authenticator: account,
      timeout: 10000,
      path: serverGamePath,
      version: this.config.game_version,
      detached: launcherSettings.launcher.close === "close-all" ? false : true,
      downloadFileMultiple: 30,
      loader: {
        type: this.config.loader.type,
        build: loaderBuild,
        enable: this.config.loader.enable,
      },
      verify: this.config.verify,
      ignored: [
        ...(Array.isArray(this.config.ignored)
          ? this.config.ignored
          : Object.values(this.config.ignored)),
        "launcher_config",
        ...softVerifyPaths,  // Добавляем папки с soft_verify
      ],
      intelEnabledMac:
        process.platform === "darwin" && process.arch === "arm64",
      downloadFileMultiple: 30,
      JVM_ARGS: jvmArgs,
      GAME_ARGS: [],
      java: javaConfig,
      memory: {
        min: `${ram.ramMin * 1024}M`,
        max: `${ram.ramMax * 1024}M`,
      },
    };
  }

  getBaseUrl(clientPath = null) {
    const baseUrl = getSettingsUrl().endsWith("/")
      ? getSettingsUrl()
      : `${getSettingsUrl()}/`;

    if (pkg.env === "azuriom") {
      const filesUrl = `${baseUrl}api/centralcorp/files`;
      // Добавляем server_id и client_path если выбран сервер
      if (this.currentServer) {
        const params = new URLSearchParams({
          server_id: this.currentServer.id
        });

        // Добавляем client_path если он указан
        if (clientPath) {
          params.append('client_path', clientPath);
        }

        return `${filesUrl}?${params.toString()}`;
      }
      return filesUrl;
    }

    return `${baseUrl}data/`;
  }

  setupLaunchListeners(launch, info, progressBar, playBtn, launcherSettings, opts) {
    let currentDownloadFile = null;
    let lastSpeed = 0;
    let gameStarted = false;
    let checkCompleted = false;
    let lastProgress = 0;
    let lastTime = Date.now();
    let speedSamples = []; // Массив последних измерений скорости
    const maxSamples = 10; // Количество сэмплов для усреднения

    console.log('[Launch] Setting up launch listeners...');

    launch.on("extract", async (extract) => {
      console.log('[Launch] Extract event:', extract);
      gameConsole.addConsoleLine(`Распаковка: ${extract}`, 'info');

      // Запускаем валидацию файлов после распаковки Forge
      if (!checkCompleted) {
        checkCompleted = true;
        console.log('[FileProtection] Extract completed, starting file protection validation...');
        await this.validateProtectedFiles(opts, info, gameConsole);
      }
    });

    launch.on("progress", (progress, size) => {
      console.log('[Launch] Progress event:', progress, '/', size);
      this.updateProgressBar(progressBar, info, progress, size, t("download"));

      // Вычисляем скорость загрузки
      const now = Date.now();
      const timeDiff = (now - lastTime) / 1000; // в секундах
      if (timeDiff > 0.1) { // Обновляем только если прошло больше 100мс
        const progressDiff = progress - lastProgress;
        const currentSpeed = progressDiff / timeDiff; // байт в секунду

        // Добавляем в массив сэмплов
        speedSamples.push(currentSpeed);
        if (speedSamples.length > maxSamples) {
          speedSamples.shift(); // Удаляем старый сэмпл
        }

        // Вычисляем среднюю скорость
        lastSpeed = speedSamples.reduce((a, b) => a + b, 0) / speedSamples.length;

        lastProgress = progress;
        lastTime = now;
      }

      const percent = (progress / size) * 100;
      const speed = downloadManager.formatSpeed(lastSpeed);
      this.updateLoadingScreen(percent, speed, progress, size);
    });

    launch.on("check", async (progress, size) => {
      console.log('[Launch] Check event:', progress, '/', size);
      this.updateProgressBar(progressBar, info, progress, size, t("verification"));

      const percent = (progress / size) * 100;
      this.updateLoadingScreen(percent, '—', progress, size);

      // Когда проверка завершена (100%), запускаем валидацию защищенных файлов
      if (progress === size && !checkCompleted) {
        checkCompleted = true;
        console.log('[FileProtection] Check completed, starting file protection validation...');
        await this.validateProtectedFiles(opts, info, gameConsole);
      }
    });

    // Дополнительный триггер валидации на событие "patch" (для Forge)
    launch.on("patch", async (patch) => {
      info.innerHTML = t("patch_in_progress");
      console.log('[Forge] Patching:', patch);
      gameConsole.addConsoleLine('Применение патчей Forge...', 'info');

      // Запускаем валидацию файлов если еще не запускали
      if (!checkCompleted) {
        checkCompleted = true;
        console.log('[FileProtection] Patch event triggered, starting file protection validation...');
        await this.validateProtectedFiles(opts, info, gameConsole);
      }
    });

    launch.on("download", (fileName) => {
      if (currentDownloadFile) {
        gameConsole.updateDownloadFile(currentDownloadFile, 'completed');
      }
      currentDownloadFile = gameConsole.addDownloadFile(fileName, 'downloading');
    });

    launch.on("data", async (e) => {
      // Запускаем валидацию файлов ПЕРЕД первым выводом игры (если еще не запускали)
      if (!checkCompleted) {
        checkCompleted = true;
        console.log('[FileProtection] Data event triggered, starting file protection validation...');
        await this.validateProtectedFiles(opts, info, gameConsole);
      }

      // Переключаемся на консоль игры только один раз при первом выводе игры
      if (!gameStarted) {
        gameStarted = true;
        gameConsole.show();
        gameConsole.addConsoleLine('Запуск Minecraft...', 'success');

        const loadLeft = document.querySelector('.load-left');
        if (loadLeft) loadLeft.classList.add('game-started');
        const progressCard = document.getElementById('loading-progress-card');
        if (progressCard) progressCard.style.display = 'none';
        const cancelBtn = document.getElementById('loading-cancel-btn');
        if (cancelBtn) cancelBtn.style.display = 'none';
      }

      this.handleLaunchData(e, info, progressBar, playBtn, launcherSettings);
    });

    launch.on("close", (code) => {
      this.handleLaunchClose(code, info, progressBar, playBtn, launcherSettings);
      gameConsole.addConsoleLine(`Игра завершена с кодом: ${code}`, code === 0 ? 'success' : 'warn');

      // Автоматически скрываем консоль через 3 секунды после успешного завершения
      if (code === 0) {
        gameConsole.hide();
      }
    });

    launch.on("error", (err) => {
      console.error('[Launch Error]', err);
      gameConsole.addConsoleLine(`Ошибка запуска: ${err}`, 'error');

      // Показываем полную информацию об ошибке
      if (err.toString().includes('Forge')) {
        gameConsole.addConsoleLine('Проверьте что Java установлена правильно и папка игры доступна для записи', 'warn');
        gameConsole.addConsoleLine('Путь к игре: ' + serverGamePath, 'info');
      }

      // Сбрасываем UI
      info.textContent = 'Ошибка запуска';
      playBtn.style.display = "inline-flex";
      progressBar.style.width = "0%";
    });
  }

  updateLoadingScreen(percent, speed, progress, size) {
    const progressFill = document.getElementById("loading-progress-fill");
    const progressPercent = document.getElementById("loading-progress-percent");
    const filesCount = document.getElementById("loading-files-count");
    const speedElement = document.getElementById("loading-speed");

    if (progressFill) progressFill.style.width = `${Math.min(100, Math.max(0, percent))}%`;
    if (progressPercent) progressPercent.innerHTML = `${Math.round(percent)}<small>%</small>`;
    if (filesCount) {
      filesCount.textContent = `${downloadManager.formatBytes(progress)} из ${downloadManager.formatBytes(size)}`;
    }
    if (speedElement) speedElement.textContent = speed;
  }

  updateProgressBar(progressBar, info, progress, size, text) {
    progressBar.style.display = "block";
    info.innerHTML = text;
    ipcRenderer.send("main-window-progress", { progress, size });
    progressBar.style.width = `${Math.min(100, Math.max(0, (progress / size) * 100))}%`;
  }

  async validateProtectedFiles(opts, info, gameConsole) {
    console.log('[FileProtection] === validateProtectedFiles called ===');
    console.log('[FileProtection] this.fileProtection:', !!this.fileProtection);
    console.log('[FileProtection] this.currentServer:', !!this.currentServer);
    console.log('[FileProtection] opts.path:', opts.path);

    // Проверяем, загружен ли модуль защиты файлов
    if (!this.fileProtection || !this.currentServer) {
      console.log('[FileProtection] Модуль защиты не загружен или сервер не выбран');
      return;
    }

    try {
      console.log('[FileProtection] Запуск валидации защищенных файлов...');
      console.log('[FileProtection] Маркеров загружено:', this.fileProtection.markedFiles.length);
      info.innerHTML = 'Проверка защищенных файлов...';
      gameConsole.addConsoleLine('Проверка защищенных файлов...', 'info');

      // Создаем валидатор
      const validator = new FileProtectionValidator(this.fileProtection, opts.path);
      console.log('[FileProtection] Валидатор создан');

      // URL для получения списка файлов с сервера (нужен для проверки хешей)
      const settingsUrl = getSettingsUrl();
      const baseUrl = settingsUrl.endsWith('/') ? settingsUrl : `${settingsUrl}/`;
      const manifestUrl = `${baseUrl}api/centralcorp/files?server_id=${this.currentServer.id}`;
      console.log('[FileProtection] Manifest URL:', manifestUrl);

      // Загружаем список файлов с сервера
      console.log('[FileProtection] Загрузка списка файлов с сервера...');
      let serverFiles = [];
      try {
        const response = await fetch(manifestUrl);
        if (response.ok) {
          const data = await response.json();
          serverFiles = Array.isArray(data) ? data : (data.files || data.data || []);
          console.log('[FileProtection] Загружено файлов с сервера:', Array.isArray(serverFiles) ? serverFiles.length : 'not an array');
        } else {
          console.warn('[FileProtection] Не удалось загрузить список файлов:', response.status);
        }
      } catch (error) {
        console.error('[FileProtection] Ошибка загрузки списка файлов:', error);
      }

      // Убедимся, что serverFiles это массив
      if (!Array.isArray(serverFiles)) {
        serverFiles = serverFiles.files || serverFiles.data || [];
      }

      // Очистка модов, отсутствующих на серверной части
      if (serverFiles && serverFiles.length > 0) {
        const modsDir = path.join(opts.path, 'mods');
        if (fs.existsSync(modsDir)) {
          const serverModPaths = serverFiles
            .map(f => (f.path || f.name || '').replace(/\\/g, '/'))
            .filter(p => p.includes('mods/'));

          let optionalModsAllowed = [];
          try {
            const launcherConfigDir = path.join(
              dataDirectory,
              process.platform == "darwin"
                ? this.config.dataDirectory
                : `.${this.config.dataDirectory}`,
              "launcher_config",
            );
            const modsConfigFile = path.join(launcherConfigDir, "mods_config.json");
            if (fs.existsSync(modsConfigFile)) {
              const modsConfig = JSON.parse(fs.readFileSync(modsConfigFile, 'utf8'));
              for (const [modName, enabled] of Object.entries(modsConfig)) {
                if (enabled) {
                  optionalModsAllowed.push(modName);
                }
              }
            }
          } catch (e) {
            console.error('[ModCleanup] Error reading mods_config.json:', e);
          }

          console.log('[ModCleanup] Server mod paths:', serverModPaths);
          const localFiles = fs.readdirSync(modsDir);
          console.log('[ModCleanup] Local files in mods:', localFiles);
          for (const file of localFiles) {
            if (file.endsWith('.jar') || file.endsWith('.jar-disable')) {
              const cleanFileName = file.replace('.jar-disable', '.jar');
              const relativePath = `mods/${file}`;
              const cleanRelativePath = `mods/${cleanFileName}`;

              const existsOnServer = serverModPaths.some(p => p.endsWith(cleanFileName) || p === relativePath || p === cleanRelativePath);
              const isOptionalAllowed = optionalModsAllowed.some(mod => cleanFileName.startsWith(mod));

              console.log(`[ModCleanup] Checking mod: ${file} | existsOnServer: ${existsOnServer} | isOptionalAllowed: ${isOptionalAllowed}`);

              if (!existsOnServer && !isOptionalAllowed) {
                const fullModPath = path.join(modsDir, file);
                try {
                  fs.unlinkSync(fullModPath);
                  console.log(`[ModCleanup] Удален отсутствующий на сервере мод: ${file}`);
                  gameConsole.addConsoleLine(`Удален устаревший/лишний мод: ${file}`, 'warn');
                } catch (err) {
                  console.error(`[ModCleanup] Не удалось удалить мод ${file}:`, err);
                }
              }
            }
          }
        }
      }

      // Запускаем валидацию
      console.log('[FileProtection] Запуск validateAll...');
      const result = await validator.validateAll(serverFiles);
      console.log('[FileProtection] validateAll завершен:', result);

      if (result.valid) {
        console.log('[FileProtection] Все защищенные файлы в порядке');
        gameConsole.addConsoleLine('Защищенные файлы проверены ✓', 'success');
      } else {
        console.warn('[FileProtection] Обнаружены нарушения:', result.strictViolations.length);
        console.warn('[FileProtection] Все нарушения:', result.allViolations);
        console.warn('[FileProtection] Crash markers:', result.crashMarkers);
        gameConsole.addConsoleLine(`Обнаружено нарушений: ${result.strictViolations.length}`, 'warn');

        // Если есть критические нарушения - они записаны в file_violations.json
        // Мод прочитает этот файл и крашнет игру при запуске
        if (result.crashMarkers.length > 0) {
          gameConsole.addConsoleLine('Обнаружены изменения в защищенных файлах', 'warn');
          gameConsole.addConsoleLine('При запуске игра будет остановлена', 'warn');
        }
      }
    } catch (error) {
      console.error('[FileProtection] Ошибка при валидации файлов:', error);
      console.error('[FileProtection] Stack trace:', error.stack);
      gameConsole.addConsoleLine('Ошибка проверки защищенных файлов', 'error');
    }
  }

  formatTime(time) {
    const hours = Math.floor(time / 3600);
    const minutes = Math.floor((time - hours * 3600) / 60);
    const seconds = Math.floor(time - hours * 3600 - minutes * 60);
    return `${hours}h ${minutes}m ${seconds}s`;
  }

  handleLaunchData(e, info, progressBar, playBtn, launcherSettings) {
    new logger("Minecraft", "#36b030");
    if (launcherSettings.launcher.close === "close-launcher")
      ipcRenderer.send("main-window-hide");
    ipcRenderer.send("main-window-progress-reset");
    progressBar.style.width = "0%";
    info.textContent = t("starting");
    console.log(e);

    // Логирование вывода игры в консоль
    if (e && typeof e === 'string') {
      const line = e.trim();
      if (line) {
        let type = 'info';
        if (line.includes('ERROR') || line.includes('Error')) type = 'error';
        else if (line.includes('WARN') || line.includes('Warning')) type = 'warn';
        else if (line.includes('INFO')) type = 'info';
        else if (line.includes('DEBUG')) type = 'debug';

        gameConsole.addConsoleLineRaw(line);
      }
    }
  }

  handleLaunchClose(code, info, progressBar, playBtn, launcherSettings) {
    if (launcherSettings.launcher.close === "close-launcher")
      ipcRenderer.send("main-window-show");
    progressBar.style.width = "0%";
    playBtn.style.display = "inline-flex";
    info.textContent = t("verification");

    const loadLeft = document.querySelector('.load-left');
    if (loadLeft) loadLeft.classList.remove('game-started');
    const progressCard = document.getElementById('loading-progress-card');
    if (progressCard) progressCard.style.display = '';
    const cancelBtn = document.getElementById('loading-cancel-btn');
    if (cancelBtn) cancelBtn.style.display = '';

    new logger("Launcher", "#7289da");
    console.log("Close");
  }

  async initStatusServer() {
    // Статус серверов теперь отображается в карточках
    // Метод оставлен для совместимости, но логика перенесена в checkServerStatus
    console.log("Server status check initialized via card system");
  }

  async initAdvert() {
    const advertBanner = document.querySelector(".advert-banner");
    if (!advertBanner) {
      console.log('[initAdvert] Advert banner element not found, skipping');
      return;
    }

    if (this.config.alert_activate) {
      const message = this.config.alert_msg;
      const firstParagraph = message.split("</p>")[0] + "</p>";
      const scrollingText = document.createElement("div");
      scrollingText.classList.add("scrolling-text");
      scrollingText.innerHTML = `${firstParagraph}`;
      advertBanner.innerHTML = "";
      advertBanner.appendChild(scrollingText);
      scrollingText.classList.toggle("no-scroll", !this.config.alert_scroll);
      advertBanner.style.display = "block";
    } else {
      advertBanner.style.display = "none";
    }
  }

  initBtn() {
    // Settings button (old structure)
    document.querySelector(".settings-btn")?.addEventListener("click", () => {
      changePanel("settings");
    });

    // Settings button (new structure - sidebar nav-item)
    document.getElementById("nav-settings")?.addEventListener("click", () => {
      changePanel("settings");
    });

    // Profile/Account button (player-card in sidebar)
    document.getElementById("player-card-btn")?.addEventListener("click", async () => {
      changePanel("account");
      await window.launcherPanels?.account?.refreshProfile();
    });

    // External navigation links
    const baseUrl = getSettingsUrl().endsWith('/') ? getSettingsUrl() : `${getSettingsUrl()}/`;

    // Old structure handlers
    document.getElementById("news-btn")?.addEventListener("click", () => {
      shell.openExternal(`${baseUrl}news`);
    });

    document.getElementById("forum-btn")?.addEventListener("click", () => {
      shell.openExternal(`${baseUrl}forum`);
    });

    document.getElementById("telegram-btn")?.addEventListener("click", () => {
      shell.openExternal(`https://t.me/lumine_li`);
    });

    document.getElementById("shop-btn")?.addEventListener("click", () => {
      shell.openExternal(`${baseUrl}shop`);
    });

    document.getElementById("wiki-btn")?.addEventListener("click", () => {
      shell.openExternal(`${baseUrl}wiki`);
    });

    // New structure - sidebar nav items that open external links
    const navItems = document.querySelectorAll('.nav-item[href]');
    navItems.forEach(item => {
      item.addEventListener('click', (e) => {
        e.preventDefault();
        const href = item.getAttribute('href');
        if (href && href.startsWith('http')) {
          shell.openExternal(href);
        }
      });
    });
  }

  async getDate(e) {
    const date = new Date(e);
    const year = date.getFullYear();
    const month = date.getMonth();
    const day = date.getDate();
    const months = [
      t("january"),
      t("february"),
      t("march"),
      t("april"),
      t("may"),
      t("june"),
      t("july"),
      t("august"),
      t("september"),
      t("october"),
      t("november"),
      t("december"),
    ];
    return { year, month: months[month], day };
  }

  async verifyModsBeforeLaunch() {
    const modsDir = path.join(
      dataDirectory,
      process.platform == "darwin"
        ? this.config.dataDirectory
        : `.${this.config.dataDirectory}`,
      "mods",
    );
    const launcherConfigDir = path.join(
      dataDirectory,
      process.platform == "darwin"
        ? this.config.dataDirectory
        : `.${this.config.dataDirectory}`,
      "launcher_config",
    );
    const modsConfigFile = path.join(launcherConfigDir, "mods_config.json");

    if (!fs.existsSync(modsDir) || !fs.existsSync(modsConfigFile)) {
      console.log(
        "Mods directory or config not found, skipping mod verification (first launch).",
      );
      return;
    }

    let modsConfig;
    try {
      modsConfig = JSON.parse(fs.readFileSync(modsConfigFile));
    } catch (error) {
      console.error("Failed to read mods config file:", error);
      return;
    }

    for (const mod in modsConfig) {
      const modFiles = fs
        .readdirSync(modsDir)
        .filter(
          (file) =>
            file.startsWith(mod) &&
            (file.endsWith(".jar") || file.endsWith(".jar-disable")),
        );
      if (modFiles.length > 0) {
        const modFile = modFiles[0];
        const modFilePath = path.join(modsDir, modFile);
        const newModFilePath = modsConfig[mod]
          ? modFilePath.replace(".jar-disable", ".jar")
          : modFilePath.endsWith(".jar-disable")
            ? modFilePath
            : `${modFilePath}.disable`;
        if (modFilePath !== newModFilePath) {
          fs.renameSync(modFilePath, newModFilePath);
        }
      }
    }
  }

  displayEmptyModsMessage(modsListElement) {
    const modElement = document.createElement("div");
    modElement.innerHTML = `
            <div class="mods-container-empty">
              <h2>${t("optional_mods_not_downloaded")}</h2>
            </div>`;
    modsListElement.appendChild(modElement);
  }

  updateRole(account) {
    console.log('[Home.updateRole] Called with account:', account);
    const playerName = document.querySelector(".player-name");
    const playerRoleText = document.querySelector(".player-role-text");

    console.log('[Home.updateRole] playerName element:', playerName);
    console.log('[Home.updateRole] playerRoleText element:', playerRoleText);

    // Оновлюємо нікнейм
    if (playerName) {
      console.log('[Home.updateRole] Setting player name to:', account.name);
      playerName.textContent = account.name;
    } else {
      console.error('[Home.updateRole] playerName element not found!');
    }

    // Оновлюємо роль
    if (account.user_info && account.user_info.role) {
      const roleName = account.user_info.role.name;
      console.log('[Home.updateRole] Setting role to:', roleName);

      if (playerRoleText) {
        playerRoleText.textContent = roleName;
        playerRoleText.style.display = "";
      } else {
        console.error('[Home.updateRole] playerRoleText element not found!');
      }
    } else {
      if (playerRoleText) {
        playerRoleText.style.display = "none";
      }
      console.log('[Home.updateRole] No role info in account');
    }
  }

  updateWhitelist(account) {
    const playBtn = document.querySelector(".play-btn");
    if (
      this.config.whitelist_activate &&
      !this.config.whitelist.includes(account.name) &&
      !this.config.whitelist_roles.includes(account.user_info.role.name)
    ) {
      playBtn.style.background = "#696969";
      playBtn.style.pointerEvents = "none";
      playBtn.style.boxShadow = "none";
      playBtn.style.opacity = "0.6";
    } else {
      playBtn.style.background = "";
      playBtn.style.pointerEvents = "auto";
      playBtn.style.boxShadow = "";
      playBtn.style.opacity = "1";
    }
  }

  async updatePlayerInfo(account) {
    try {
      // Если аккаунт передан напрямую, используем его
      if (account) {
        this.updateRole(account);
        return;
      }

      // Иначе читаем из базы данных
      const uuid = await this.database.get('1234', 'accounts-selected');
      if (!uuid?.value?.selected) return;

      const accountRecord = await this.database.get(uuid.value.selected, 'accounts');
      if (!accountRecord?.value) return;

      this.updateRole(accountRecord.value);
    } catch (error) {
      console.error('Error updating player info:', error);
    }
  }

  initSidebarToggle() {
    const sidebar = document.querySelector('.sidebar');
    const toggleBtn = document.querySelector('.sidebar-toggle');
    const logoImg = document.querySelector('.sidebar-top img');

    if (!sidebar || !toggleBtn) return;

    toggleBtn.addEventListener('click', () => {
      sidebar.classList.toggle('collapsed');

      // Зміна логотипу при згортанні
      if (sidebar.classList.contains('collapsed')) {
        logoImg.src = 'assets/images/center-logo.svg';
      } else {
        logoImg.src = 'assets/images/logo.png';
      }
    });
  }
}

export default Home;
