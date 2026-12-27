/**
 * Download Manager
 * Управляет отдельным окном для загрузки файлов
 */

class DownloadManager {
    constructor() {
        this.overlay = null;
        this.progressFill = null;
        this.statusText = null;
        this.speedText = null;
        this.serverNameElement = null;
        this.serverAvatarElement = null;
        this.closeBtn = null;
        this.isVisible = false;
    }

    init() {
        this.overlay = document.getElementById('download-overlay');
        this.progressFill = document.getElementById('download-progress-bar-fill');
        this.statusText = document.getElementById('download-status-text');
        this.speedText = document.getElementById('download-speed-text');
        this.serverNameElement = document.getElementById('download-server-name');
        this.serverAvatarElement = document.getElementById('download-server-avatar');
        this.closeBtn = document.getElementById('download-close-btn');

        if (this.closeBtn) {
            this.closeBtn.addEventListener('click', () => this.hide());
        }

        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && this.isVisible) {
                this.hide();
            }
        });
    }

    show() {
        if (!this.overlay) this.init();
        this.overlay.classList.add('visible');
        this.isVisible = true;
        this.reset();
    }

    hide() {
        if (this.overlay) {
            this.overlay.classList.remove('visible');
            this.isVisible = false;
        }
    }

    reset() {
        this.updateProgress(0, '0 KB/s');
        this.statusText.textContent = 'Проверка файлов...';
    }

    setServerInfo(serverName, serverAvatarUrl) {
        if (this.serverNameElement) {
            this.serverNameElement.textContent = serverName;
        }

        if (this.serverAvatarElement) {
            if (serverAvatarUrl) {
                this.serverAvatarElement.innerHTML = `<img src="${serverAvatarUrl}" alt="${serverName}">`;
            } else {
                this.serverAvatarElement.innerHTML = `<div style="font: 600 32px/1 'Poppins', sans-serif; color: #01C5FF;">${serverName.charAt(0).toUpperCase()}</div>`;
            }
        }
    }

    updateProgress(percent, speed) {
        if (this.progressFill) {
            this.progressFill.style.width = `${Math.min(100, Math.max(0, percent))}%`;
        }

        if (this.statusText) {
            this.statusText.textContent = `Скачано ${Math.round(percent)}%`;
        }

        if (speed && this.speedText) {
            this.speedText.textContent = speed;
        }
    }

    formatBytes(bytes, decimals = 2) {
        if (bytes === 0) return '0 B';
        const k = 1024;
        const dm = decimals < 0 ? 0 : decimals;
        const sizes = ['B', 'KB', 'MB', 'GB'];
        const i = Math.floor(Math.log(bytes) / Math.log(k));
        return parseFloat((bytes / Math.pow(k, i)).toFixed(dm)) + ' ' + sizes[i];
    }

    formatSpeed(bytesPerSecond) {
        return `${this.formatBytes(bytesPerSecond)}/s`;
    }
}

const downloadManager = new DownloadManager();

export default downloadManager;
