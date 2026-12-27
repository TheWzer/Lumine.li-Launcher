/**
 * Валидатор защиты файлов
 * Проверяет файлы в защищенных папках ПОСЛЕ загрузки клиента minecraft-java-core
 *
 * @author CentralCorp Team
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

class FileProtectionValidator {
    constructor(fileProtection, gamePath) {
        this.fileProtection = fileProtection;
        this.gamePath = gamePath;
        this.violations = [];
    }

    /**
     * Вычислить SHA1 хеш файла
     */
    calculateFileHash(filePath) {
        if (!fs.existsSync(filePath)) return null;

        const fileBuffer = fs.readFileSync(filePath);
        const hashSum = crypto.createHash('sha1');
        hashSum.update(fileBuffer);
        return hashSum.digest('hex');
    }

    /**
     * Получить список файлов в папке рекурсивно
     */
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

    /**
     * Получить список файлов с сервера (из manifest)
     * @param {string} manifestUrl - URL для получения файлов
     */
    async fetchServerFiles(manifestUrl) {
        try {
            console.log('[FileProtection] Загрузка списка файлов с сервера:', manifestUrl);
            const response = await fetch(manifestUrl);

            if (!response.ok) {
                console.warn('[FileProtection] Не удалось загрузить список файлов:', response.status);
                return [];
            }

            const data = await response.json();
            const files = Array.isArray(data) ? data : (data.files || data.data || []);
            console.log(`[FileProtection] Загружено ${files.length} файлов из манифеста`);

            return files;
        } catch (error) {
            console.error('[FileProtection] Ошибка загрузки списка файлов:', error);
            return [];
        }
    }

    /**
     * Проверить защищенную папку ПОСЛЕ того как minecraft-java-core завершил загрузку
     * @param {object} marker - маркер папки
     * @param {array} serverFiles - список файлов с сервера
     */
    async validateProtectedFolder(marker, serverFiles) {
        const folderPath = path.join(this.gamePath, marker.path);

        console.log(`[FileProtection] ============================================`);
        console.log(`[FileProtection] Проверка папки: ${marker.path}`);
        console.log(`[FileProtection] Полный путь: ${folderPath}`);
        console.log(`[FileProtection] Режим: ${marker.type}, soft_verify: ${marker.soft_verify}`);

        // Если soft_verify = true, пропускаем проверку (разрешены изменения)
        if (marker.soft_verify) {
            console.log(`[FileProtection] Папка ${marker.path} использует мягкую проверку, пропускаем`);
            return { valid: true, violations: [] };
        }

        const violations = [];

        // Если папка не существует - это нормально, файлы будут созданы при первом запуске
        if (!fs.existsSync(folderPath)) {
            console.log(`[FileProtection] Папка ${marker.path} не существует (будет создана)`);
            return { valid: true, violations: [] };
        }

        // Получаем список локальных файлов
        const localFiles = this.getFilesInDirectory(folderPath);
        console.log(`[FileProtection] Локальных файлов найдено: ${localFiles.length}`);
        if (localFiles.length > 0) {
            console.log(`[FileProtection] Первые 5 локальных файлов:`, localFiles.slice(0, 5));
        }

        // Фильтруем серверные файлы для этой папки
        const serverFolderFiles = serverFiles.filter(f => {
            const normalized = f.path.replace(/\\/g, '/');
            return normalized.startsWith(marker.path);
        });
        console.log(`[FileProtection] Серверных файлов для папки: ${serverFolderFiles.length}`);
        if (serverFolderFiles.length > 0) {
            console.log(`[FileProtection] Первые 5 серверных файлов:`, serverFolderFiles.slice(0, 5).map(f => f.path));
        }

        // Создаем Map серверных файлов для быстрого поиска
        const serverFilesMap = new Map();
        for (const file of serverFolderFiles) {
            const relativePath = file.path.replace(marker.path, '').replace(/^\/+/, '');
            serverFilesMap.set(relativePath, file);
        }
        console.log(`[FileProtection] Серверных файлов в Map: ${serverFilesMap.size}`);

        // ВАЖНО: Проверяем только ЛИШНИЕ файлы (которых нет на сервере)
        // minecraft-java-core уже скачал/проверил все нужные файлы
        for (const localFile of localFiles) {
            const serverFile = serverFilesMap.get(localFile);

            if (!serverFile) {
                // Файл есть локально, но его НЕТ на сервере - это лишний файл!
                console.log(`[FileProtection] Лишний файл обнаружен: ${localFile}`);
                violations.push({
                    type: 'extra_file',
                    path: path.join(marker.path, localFile),
                    message: `Обнаружен лишний файл: ${localFile}`
                });

                // Удаляем лишний файл
                const fullPath = path.join(folderPath, localFile);
                console.log(`[FileProtection] Попытка удалить: ${fullPath}`);
                try {
                    fs.unlinkSync(fullPath);
                    console.log(`[FileProtection] ✓ Удален лишний файл: ${localFile}`);
                } catch (err) {
                    console.error(`[FileProtection] ✗ Ошибка удаления файла ${localFile}:`, err);
                }
            }
            // НЕ проверяем хеши - minecraft-java-core уже это сделал!
        }

        const isValid = violations.length === 0;

        if (!isValid) {
            console.warn(`[FileProtection] Обнаружены нарушения в папке ${marker.path}: ${violations.length}`);
            console.warn(`[FileProtection] Нарушения:`, violations);
        } else {
            console.log(`[FileProtection] ✓ Папка ${marker.path} прошла проверку`);
        }
        console.log(`[FileProtection] ============================================`);

        return {
            valid: isValid,
            violations,
            marker
        };
    }

    /**
     * Проверить все защищенные папки ПОСЛЕ завершения загрузки minecraft-java-core
     * @param {string|array|object} manifestUrlOrFiles - URL, массив файлов или объект с files
     */
    async validateAll(manifestUrlOrFiles = null) {
        if (!this.fileProtection) {
            console.log('[FileProtection] Модуль защиты не загружен');
            return { valid: true, violations: [] };
        }

        // Получаем список файлов с сервера
        let serverFiles = [];
        if (manifestUrlOrFiles) {
            if (Array.isArray(manifestUrlOrFiles)) {
                serverFiles = manifestUrlOrFiles;
            } else if (typeof manifestUrlOrFiles === 'string') {
                serverFiles = await this.fetchServerFiles(manifestUrlOrFiles);
            } else if (manifestUrlOrFiles.files && Array.isArray(manifestUrlOrFiles.files)) {
                serverFiles = manifestUrlOrFiles.files;
            } else if (manifestUrlOrFiles.data && Array.isArray(manifestUrlOrFiles.data)) {
                serverFiles = manifestUrlOrFiles.data;
            }
        }

        const allViolations = [];
        const strictViolations = [];
        const crashMarkers = []; // Папки, которые должны вызвать краш при изменениях в игре

        // Получаем все маркеры папок
        const folderMarkers = this.fileProtection.markedFiles.filter(m => m.is_folder);

        console.log(`[FileProtection] Проверка ${folderMarkers.length} защищенных папок`);

        for (const marker of folderMarkers) {
            const result = await this.validateProtectedFolder(marker, serverFiles);

            if (!result.valid) {
                allViolations.push(...result.violations);

                // Если это НЕ soft_verify (строгая проверка), добавляем в критические нарушения
                if (!marker.soft_verify) {
                    strictViolations.push(...result.violations);

                    // Добавляем маркер в список для краша, если тип = "strict"
                    if (marker.type === 'strict' || marker.type === 'crash_on_change') {
                        crashMarkers.push({
                            path: marker.path,
                            violations: result.violations
                        });
                    }
                }
            }
        }

        const hasStrictViolations = strictViolations.length > 0;
        const hasCrashMarkers = crashMarkers.length > 0;

        if (hasStrictViolations) {
            console.warn('[FileProtection] Обнаружены нарушения в защищенных папках');
        }

        // Создаем файл с информацией о нарушениях для мода ТОЛЬКО если есть strict нарушения
        if (hasCrashMarkers) {
            await this.writeViolationsFile(crashMarkers);
        } else {
            // Удаляем файл нарушений, если нарушений нет
            await this.clearViolationsFile();
        }

        return {
            valid: !hasStrictViolations,
            allViolations,
            strictViolations,
            crashMarkers,
            needsRedownload: false // minecraft-java-core уже всё скачал
        };
    }

    /**
     * Записать файл с информацией о нарушениях для мода
     * Мод будет читать этот файл при запуске игры и крашить при обнаружении нарушений
     */
    async writeViolationsFile(crashMarkers) {
        const violationsFilePath = path.join(this.gamePath, 'launcher_config', 'file_violations.json');
        const launcherConfigDir = path.join(this.gamePath, 'launcher_config');

        // Создаем директорию если её нет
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

    /**
     * Удалить файл с нарушениями (если нарушений больше нет)
     */
    async clearViolationsFile() {
        const violationsFilePath = path.join(this.gamePath, 'launcher_config', 'file_violations.json');

        if (fs.existsSync(violationsFilePath)) {
            fs.unlinkSync(violationsFilePath);
            console.log('[FileProtection] Файл нарушений удален');
        }
    }
}

// Экспортируем для использования в Node.js и Electron
module.exports = FileProtectionValidator;

// Экспортируем для использования в браузере
if (typeof window !== 'undefined') {
    window.FileProtectionValidator = FileProtectionValidator;
}
