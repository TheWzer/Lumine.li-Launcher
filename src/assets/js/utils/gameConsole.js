/**
 * Game Console Manager
 * Управляет окном консоли запуска игры (только логи)
 */

class GameConsole {
    constructor() {
        this.overlay = null;
        this.consoleOutput = null;
        this.isVisible = false;
        this.autoScroll = true;
    }

    init() {
        this.overlay = document.getElementById('game-console-overlay');
        this.consoleOutput = document.getElementById('loading-console-output') || document.getElementById('console-output');
        this.isEmbedded = Boolean(document.getElementById('loading-console-output'));

        const closeBtn = document.getElementById('console-close-btn');
        if (closeBtn) {
            closeBtn.addEventListener('click', () => this.hide());
        }

        const autoscrollToggle = document.getElementById('autoscroll-toggle');
        if (autoscrollToggle) {
            autoscrollToggle.classList.add('active');
            autoscrollToggle.addEventListener('click', (e) => {
                e.preventDefault();
                this.autoScroll = !this.autoScroll;
                autoscrollToggle.style.opacity = this.autoScroll ? '1' : '0.5';
                autoscrollToggle.style.borderColor = this.autoScroll ? 'var(--line)' : 'rgba(207,90,90,0.5)';
                autoscrollToggle.textContent = this.autoScroll ? 'автопрокрутка' : 'прокрутка выкл';
            });
        }

        // Закрытие по ESC
        document.addEventListener('keydown', (e) => {
            if (e.key === 'Escape' && this.isVisible) {
                this.hide();
            }
        });
    }

    show() {
        if (!this.consoleOutput) this.init();
        this.isVisible = true;
    }

    hide() {
        this.isVisible = false;
    }

    clearConsole() {
        if (this.consoleOutput) {
            this.consoleOutput.innerHTML = '';
        }
    }

    addConsoleLine(message, type = 'info') {
        if (!this.consoleOutput) return;

        const line = document.createElement('div');
        line.className = `console-line ${type}`;

        const timestamp = this.getTimestamp();
        const timestampSpan = document.createElement('span');
        timestampSpan.className = 'console-timestamp';
        timestampSpan.textContent = timestamp;

        const messageSpan = document.createElement('span');
        messageSpan.textContent = message;

        line.appendChild(timestampSpan);
        line.appendChild(messageSpan);

        this.consoleOutput.appendChild(line);
        if (this.autoScroll) {
            this.consoleOutput.scrollTop = this.consoleOutput.scrollHeight;
        }
    }

    addConsoleLineRaw(message) {
        if (!this.consoleOutput) return;

        const line = document.createElement('div');
        line.className = 'console-line';
        line.textContent = message;

        this.consoleOutput.appendChild(line);
        if (this.autoScroll) {
            this.consoleOutput.scrollTop = this.consoleOutput.scrollHeight;
        }
    }

    getTimestamp() {
        const now = new Date();
        const hours = String(now.getHours()).padStart(2, '0');
        const minutes = String(now.getMinutes()).padStart(2, '0');
        const seconds = String(now.getSeconds()).padStart(2, '0');
        return `[${hours}:${minutes}:${seconds}]`;
    }
}

// Создаем глобальный экземпляр
const gameConsole = new GameConsole();

export default gameConsole;
