/**
 * @author Luuxis
 * Licensed under CC BY-NC 4.0
 * https://creativecommons.org/licenses/by-nc/4.0/
 *
 * Edited by CentralCorp Team
 */
import config from './utils/config.js';
import database from './utils/database.js';
import logger from './utils/logger.js';
import slider from './utils/slider.js';
const fs = require('fs');
const path = require('path');

// Используем глобальную переменную pkg, которая внедряется через window
const pkg = window.pkgInfo || {
    preductname: 'Lumine.li',
    version: '4.0.15',
    settings: 'https://lumine.li',
    env: 'azuriom',
    repository: {
        type: 'git',
        url: 'git+https://github.com/TheWzer/Launcher.git'
    }
};

let translations = {};
const systemLanguage = navigator.language.split('-')[0] || 'en';

function loadTranslations() {
    const translationDirectories = [
        path.join(__dirname, 'assets', 'translations'),
        path.join(__dirname, '../translations')
    ];
    const translationDirectory = translationDirectories.find(directory => fs.existsSync(directory));
    const translationPath = translationDirectory && path.join(translationDirectory, `${systemLanguage}.json`);

    if (translationPath && fs.existsSync(translationPath)) {
        translations = JSON.parse(fs.readFileSync(translationPath, 'utf8'));
        return;
    }

    const fallbackPath = translationDirectory && path.join(translationDirectory, 'en.json');
    if (fallbackPath && fs.existsSync(fallbackPath)) {
        translations = JSON.parse(fs.readFileSync(fallbackPath, 'utf8'));
        console.warn(`Translation file for language "${systemLanguage}" not found. Falling back to English.`);
        return;
    }

    console.error(`Translation directory not found for language "${systemLanguage}".`);
}

function t(key) {
    return translations[key] || key;
}

loadTranslations();

const settings_url = pkg.user ? `${pkg.settings}/${pkg.user}` : pkg.settings;

export {
    config,
    database,
    logger,
    changePanel,
    addAccount,
    slider as Slider,
    accountSelect,
    showLoadingOverlay,
    hideLoadingOverlay,
    t,
    pkg
};

function changePanel(id) {
    console.log(`[changePanel] Switching to panel: ${id}`);

    // Prefer the screen wrapper so nested layout classes cannot be activated instead.
    let panel = document.getElementById(`screen-${id}`);
    if (!panel) {
        panel = document.querySelector(`.${id}`);
    }

    const active = document.querySelector('.screen.active');

    console.log(`[changePanel] Target panel (${id}):`, panel);
    console.log(`[changePanel] Current active panel:`, active);

    if (active) {
        console.log(`[changePanel] Removing active from:`, active.classList);
        active.classList.remove("active");
    }

    if (panel) {
        console.log(`[changePanel] Adding active to panel: ${id}`);
        panel.classList.add("active");

        // При переключении на home обновляем информацию о пользователе
        if (id === 'home') {
            console.log(`[changePanel] Updating player info for home panel`);
            setTimeout(async () => {
                try {
                    const db = await new database().init();
                    const uuid = await db.get('1234', 'accounts-selected');
                    if (uuid?.value?.selected) {
                        const accountRecord = await db.get(uuid.value.selected, 'accounts');
                        if (accountRecord?.value) {
                            const playerName = document.querySelector(".player-name");
                            const playerRoleText = document.querySelector(".player-role-text");

                            if (playerName) {
                                playerName.textContent = accountRecord.value.name;
                            }

                            if (accountRecord.value.user_info && accountRecord.value.user_info.role) {
                                if (playerRoleText) {
                                    playerRoleText.textContent = accountRecord.value.user_info.role.name;
                                    playerRoleText.style.display = "";
                                }
                            } else {
                                if (playerRoleText) {
                                    playerRoleText.style.display = "none";
                                }
                            }
                        }
                    }
                } catch (error) {
                    console.error('[changePanel] Error updating player info:', error);
                }
            }, 100);
        }
    } else {
        console.error(`[changePanel] Panel with id "${id}" not found!`);
    }
}

function addAccount(data) {
    const azauth = getAzAuthUrl();
    const timestamp = new Date().getTime();
    const div = document.createElement("div");
    div.classList.add("account");
    div.id = data.uuid;
    div.innerHTML = `
        <img class="account-image" src="${azauth}api/skin-api/avatars/${data.name}/?t=${timestamp}">
        <div class="account-name">${data.name}</div>
        <div class="account-uuid">${data.uuid}</div>
        <div class="account-delete"><div class="icon-account-delete icon-account-delete-btn"></div></div>
    `;
    document.querySelector('.accounts').appendChild(div);
}

function accountSelect(uuid) {
    const account = document.getElementById(uuid);
    const pseudo = account.querySelector('.account-name').innerText;
    const activeAccount = document.querySelector('.active-account');

    if (activeAccount) activeAccount.classList.toggle('active-account');
    account.classList.add('active-account');
    headplayer(pseudo);
}

function headplayer(pseudo) {
    const azauth = getAzAuthUrl();
    const timestamp = new Date().getTime();
    const skin_url = `${azauth}api/skin-api/avatars/${pseudo}/?t=${timestamp}`;
    document.querySelector(".player-head").style.backgroundImage = `url(${skin_url})`;
}

function getAzAuthUrl() {
    const baseUrl = settings_url.endsWith('/') ? settings_url : `${settings_url}/`;
    return pkg.env === 'azuriom'
        ? baseUrl
        : config.config.azauth.endsWith('/')
            ? config.config.azauth
            : `${config.config.azauth}/`;
}

function showLoadingOverlay() {
    const existing = document.getElementById('account-loading-overlay');
    if (existing) existing.remove();

    const overlay = document.createElement('div');
    overlay.id = 'account-loading-overlay';
    overlay.innerHTML = `
        <div class="loading-spinner">
            <span class="loading-dot"></span>
        </div>
    `;
    document.body.appendChild(overlay);

    overlay.offsetHeight;
    overlay.classList.add('visible');
}

function hideLoadingOverlay() {
    const overlay = document.getElementById('account-loading-overlay');
    if (overlay) {
        overlay.classList.remove('visible');
        setTimeout(() => {
            if (overlay.parentNode) {
                overlay.remove();
            }
        }, 450);
    }
}
