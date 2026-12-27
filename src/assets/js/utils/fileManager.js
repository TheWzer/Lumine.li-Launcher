/**
 * Менеджер файлов
 * Управляет загрузкой помеченных и не помеченных файлов
 *
 * Логика:
 * - Помеченные файлы (is_marked=true) всегда проверяются по хешу и перекачиваются при различии
 * - Не помеченные файлы (is_marked=false) скачиваются только если их нет локально
 *
 * @author CentralCorp Team
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const https = require('https');
const http = require('http');

class FileManager {
  constructor(gamePath, serverFiles) {
    this.gamePath = gamePath;
    this.serverFiles = serverFiles;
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
   * Получить список файлов разделенный на помеченные и не помеченные
   */
  categorizeFiles() {
    const markedFiles = [];
    const unmarkedFiles = [];

    for (const file of this.serverFiles) {
      if (file.is_marked) {
        markedFiles.push(file);
      } else {
        unmarkedFiles.push(file);
      }
    }

    console.log(`[FileManager] Всего файлов: ${this.serverFiles.length}`);
    console.log(`[FileManager] Помеченных: ${markedFiles.length}`);
    console.log(`[FileManager] Не помеченных: ${unmarkedFiles.length}`);

    return { markedFiles, unmarkedFiles };
  }

  /**
   * Скачать файл с прогресс-баром
   */
  async downloadFile(url, destPath, onProgress = null) {
    return new Promise((resolve, reject) => {
      const protocol = url.startsWith('https') ? https : http;

      const file = fs.createWriteStream(destPath);

      protocol.get(url, (response) => {
        if (response.statusCode !== 200) {
          reject(new Error(`HTTP ${response.statusCode}: ${url}`));
          return;
        }

        const totalSize = parseInt(response.headers['content-length'], 10);
        let downloadedSize = 0;

        response.on('data', (chunk) => {
          downloadedSize += chunk.length;
          if (onProgress && totalSize) {
            onProgress(downloadedSize, totalSize);
          }
        });

        response.pipe(file);

        file.on('finish', () => {
          file.close();
          resolve(destPath);
        });
      }).on('error', (err) => {
        fs.unlink(destPath, () => {});
        reject(err);
      });
    });
  }

  /**
   * Обработать не помеченные файлы - скачать только если их нет локально
   */
  async processUnmarkedFiles(onProgress = null) {
    const { unmarkedFiles } = this.categorizeFiles();

    if (unmarkedFiles.length === 0) {
      console.log('[FileManager] Нет не помеченных файлов для обработки');
      return { downloaded: 0, skipped: 0, errors: [] };
    }

    let downloaded = 0;
    let skipped = 0;
    const errors = [];

    console.log(`[FileManager] Обработка ${unmarkedFiles.length} не помеченных файлов...`);

    for (let i = 0; i < unmarkedFiles.length; i++) {
      const file = unmarkedFiles[i];
      const filePath = path.join(this.gamePath, file.path);

      // Если файл уже существует - пропускаем
      if (fs.existsSync(filePath)) {
        console.log(`[FileManager] Пропуск (файл существует): ${file.path}`);
        skipped++;

        if (onProgress) {
          onProgress(i + 1, unmarkedFiles.length, file.path, 'skipped');
        }
        continue;
      }

      // Создаем директорию если её нет
      const dir = path.dirname(filePath);
      if (!fs.existsSync(dir)) {
        fs.mkdirSync(dir, { recursive: true });
      }

      // Скачиваем файл
      try {
        console.log(`[FileManager] Скачивание: ${file.path}`);
        await this.downloadFile(file.url, filePath, (current, total) => {
          if (onProgress) {
            const percent = (current / total) * 100;
            onProgress(i + 1, unmarkedFiles.length, file.path, 'downloading', percent);
          }
        });

        downloaded++;
        console.log(`[FileManager] Успешно скачан: ${file.path}`);

        if (onProgress) {
          onProgress(i + 1, unmarkedFiles.length, file.path, 'completed');
        }
      } catch (err) {
        console.error(`[FileManager] Ошибка скачивания ${file.path}:`, err);
        errors.push({ file: file.path, error: err.message });

        if (onProgress) {
          onProgress(i + 1, unmarkedFiles.length, file.path, 'error');
        }
      }
    }

    console.log(`[FileManager] Обработка завершена. Скачано: ${downloaded}, Пропущено: ${skipped}, Ошибок: ${errors.length}`);

    return { downloaded, skipped, errors };
  }

  /**
   * Подготовить список файлов для minecraft-java-core (только помеченные)
   * Возвращает серверные файлы в формате который ожидает minecraft-java-core
   */
  getFilesForCore() {
    const { markedFiles } = this.categorizeFiles();

    // minecraft-java-core ожидает массив файлов с path, hash, size, url
    return markedFiles.map(f => ({
      path: f.path,
      hash: f.hash,
      size: f.size,
      url: f.url
    }));
  }
}

// Экспортируем для использования в Node.js и Electron
module.exports = FileManager;

// Экспортируем для использования в браузере
if (typeof window !== 'undefined') {
  window.FileManager = FileManager;
}
