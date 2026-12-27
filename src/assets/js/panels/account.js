/**
 * @author CentralCorp Team
 * Account panel for NewDesign
 */
'use strict';

import { database, changePanel } from '../utils.js';
const { shell } = require('electron');
const pkg = window.pkgInfo || {
    preductname: 'Lumine.li',
    version: '4.0.27',
    settings: 'https://ru.lumine.li',
    env: 'azuriom'
};

function getAzAuthUrl() {
    const baseUrl = pkg.settings.endsWith('/') ? pkg.settings : `${pkg.settings}/`;
    return baseUrl;
}

class Account {
    static id = "account";

    async init(config) {
        this.config = config;
        this.database = await new database().init();
        this.skinViewer = null;

        this.initBackButton();
        this.initLogoutButton();
        this.initSkinUpload();
        this.initCapeUpload();
        this.init3DSkinViewer();
        await this.loadUserProfile();
    }

    initBackButton() {
        const backBtn = document.getElementById('account-back-btn');
        if (backBtn) {
            backBtn.addEventListener('click', () => {
                changePanel('home');
            });
        }
    }

    async refreshProfile() {
        await this.loadUserProfile();
    }

    initLogoutButton() {
        const logoutBtn = document.getElementById('logout-btn');
        if (logoutBtn) {
            logoutBtn.addEventListener('click', async () => {
                const allAccounts = await this.database.getAll('accounts');
                for (const account of allAccounts) {
                    await this.database.delete(account.value.uuid, 'accounts');
                }
                changePanel('login');
            });
        }
    }

    initSkinUpload() {
        const skinSlotBtn = document.getElementById('skin-slot-btn');
        const skinInput = document.getElementById('skin-input');

        if (skinSlotBtn && skinInput) {
            skinSlotBtn.addEventListener('click', () => {
                skinInput.click();
            });

            skinInput.addEventListener('change', async (e) => {
                const file = e.target.files[0];
                if (file) {
                    await this.handleSkinUpload(file);
                }
            });
        }
    }

    initCapeUpload() {
        const capeSlotBtn = document.getElementById('cape-slot-btn');
        const capeInput = document.getElementById('cape-input');
        const capeRemoveBtn = document.getElementById('cape-remove-btn');

        if (capeSlotBtn && capeInput) {
            capeSlotBtn.addEventListener('click', () => {
                capeInput.click();
            });

            capeInput.addEventListener('change', async (e) => {
                const file = e.target.files[0];
                if (file) {
                    await this.handleCapeUpload(file);
                }
            });
        }

        if (capeRemoveBtn) {
            capeRemoveBtn.addEventListener('click', async () => {
                await this.removeCape();
            });
        }
    }

    async handleSkinUpload(file) {
        if (!file || file.type !== 'image/png') {
            console.error('Invalid skin file');
            return;
        }

        const img = new Image();
        img.src = URL.createObjectURL(file);
        img.onload = async () => {
            if (img.width !== 64 || img.height !== 64) {
                console.error('Skin must be 64x64 pixels');
                return;
            }

            // Upload skin to server
            const uuid = (await this.database.get('1234', 'accounts-selected'))?.value?.selected;
            if (!uuid) return;

            const account = (await this.database.get(uuid, 'accounts'))?.value;
            if (!account) return;

            const formData = new FormData();
            formData.append('skin', file);

            const azauth = getAzAuthUrl();
            const response = await fetch(`${azauth}api/skin-api/upload`, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${account.access_token}`
                },
                body: formData
            });

            if (response.ok) {
                console.log('Skin uploaded successfully');
                // Update preview
                if (this.skinViewer) {
                    await this.skinViewer.loadSkin(URL.createObjectURL(file));
                }
                // Update thumbnail
                const skinThumb = document.getElementById('skin-thumb');
                if (skinThumb) {
                    skinThumb.src = URL.createObjectURL(file);
                }
            }
        };
    }

    async handleCapeUpload(file) {
        if (!file || file.type !== 'image/png') {
            console.error('Invalid cape file');
            return;
        }

        const img = new Image();
        img.src = URL.createObjectURL(file);
        img.onload = async () => {
            if (img.width !== 64 || img.height !== 32) {
                console.error('Cape must be 64x32 pixels');
                return;
            }

            // Upload cape to server
            const uuid = (await this.database.get('1234', 'accounts-selected'))?.value?.selected;
            if (!uuid) return;

            const account = (await this.database.get(uuid, 'accounts'))?.value;
            if (!account) return;

            const formData = new FormData();
            formData.append('cape', file);

            const azauth = getAzAuthUrl();
            const response = await fetch(`${azauth}api/skin-api/upload-cape`, {
                method: 'POST',
                headers: {
                    'Authorization': `Bearer ${account.access_token}`
                },
                body: formData
            });

            if (response.ok) {
                console.log('Cape uploaded successfully');
                // Update preview
                if (this.skinViewer) {
                    await this.skinViewer.loadCape(URL.createObjectURL(file));
                }
            }
        };
    }

    async removeCape() {
        const uuid = (await this.database.get('1234', 'accounts-selected'))?.value?.selected;
        if (!uuid) return;

        const account = (await this.database.get(uuid, 'accounts'))?.value;
        if (!account) return;

        const azauth = getAzAuthUrl();
        const response = await fetch(`${azauth}api/skin-api/remove-cape`, {
            method: 'POST',
            headers: {
                'Authorization': `Bearer ${account.access_token}`
            }
        });

        if (response.ok) {
            console.log('Cape removed successfully');
            if (this.skinViewer) {
                this.skinViewer.resetCape();
            }
        }
    }

    init3DSkinViewer() {
        const skinStage = document.getElementById('skin-stage');
        if (!skinStage || !window.skinview3d) {
            console.log('[init3DSkinViewer] Skin stage or skinview3d not available');
            return;
        }

        try {
            // Create canvas element for skinview3d
            const canvas = document.createElement('canvas');
            canvas.width = skinStage.offsetWidth || 400;
            canvas.height = 400;
            skinStage.appendChild(canvas);

            this.skinViewer = new skinview3d.SkinViewer({
                canvas: canvas,
                width: canvas.width,
                height: canvas.height,
                skin: "",
                cape: ""
            });

            this.skinViewer.animation = new skinview3d.IdleAnimation();
            this.skinViewer.animation.speed = 0.5;
            this.skinViewer.controls.enableZoom = false;

            // Load current user's skin
            this.loadCurrentSkin();
        } catch (error) {
            console.error('Failed to initialize 3D skin viewer:', error);
        }
    }

    async loadCurrentSkin() {
        const uuid = (await this.database.get('1234', 'accounts-selected'))?.value?.selected;
        if (!uuid) return;

        const account = (await this.database.get(uuid, 'accounts'))?.value;
        if (!account) return;

        const azauth = getAzAuthUrl();
        const timestamp = new Date().getTime();

        if (this.skinViewer) {
            try {
                await this.skinViewer.loadSkin(`${azauth}api/skin-api/skins/${account.name}?t=${timestamp}`);
                try {
                    await this.skinViewer.loadCape(`${azauth}api/skin-api/capes/${account.name}?t=${timestamp}`);
                } catch (capeError) {
                    console.log('No cape found for user');
                }
            } catch (error) {
                console.error('Failed to load skin:', error);
            }
        }
    }

    async loadUserProfile() {
        const uuid = (await this.database.get('1234', 'accounts-selected'))?.value?.selected;
        if (!uuid) return;

        const account = (await this.database.get(uuid, 'accounts'))?.value;
        if (!account) return;

        const azauth = getAzAuthUrl();
        const timestamp = new Date().getTime();

        // Update profile info
        const profileName = document.getElementById('profile-name');
        if (profileName) profileName.textContent = account.name;

        const profileAvatar = document.getElementById('profile-avatar');
        if (profileAvatar) {
            profileAvatar.src = `${azauth}api/skin-api/avatars/${account.name}?t=${timestamp}`;
        }

        const skinThumb = document.getElementById('skin-thumb');
        if (skinThumb) {
            skinThumb.src = `${azauth}api/skin-api/avatars/${account.name}?t=${timestamp}`;
        }

        // Update role
        const profileRole = document.getElementById('profile-role');
        if (profileRole && account.user_info?.role) {
            const joinDate = account.user_info.created_at
                ? new Date(account.user_info.created_at).toLocaleDateString('ru-RU', { month: 'long', year: 'numeric' })
                : 'недавно';
            profileRole.textContent = `${account.user_info.role.name} · с ${joinDate}`;
        }

        // Update balance
        const profileBalance = document.getElementById('profile-balance');
        const balance = account.user_info?.monnaie ?? account.user_info?.money;
        if (profileBalance && balance !== undefined && balance !== null) {
            profileBalance.textContent = `${balance} ₡`;
        }

        // Update email
        const profileEmail = document.getElementById('profile-email');
        const email = account.email || account.user_info?.email;
        if (profileEmail && email) {
            profileEmail.textContent = email;
        }

        // Update 2FA status
        const profile2FA = document.getElementById('profile-2fa');
        if (profile2FA) {
            profile2FA.textContent = account.user_info?.two_factor_enabled ? 'включена' : 'не настроена';
        }

        // Update last login
        const profileLastLogin = document.getElementById('profile-last-login');
        if (profileLastLogin && account.user_info?.last_login) {
            const lastLogin = new Date(account.user_info.last_login);
            const today = new Date();
            const isToday = lastLogin.toDateString() === today.toDateString();

            if (isToday) {
                profileLastLogin.textContent = `сегодня, ${lastLogin.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`;
            } else {
                const yesterday = new Date(today);
                yesterday.setDate(yesterday.getDate() - 1);
                const isYesterday = lastLogin.toDateString() === yesterday.toDateString();

                if (isYesterday) {
                    profileLastLogin.textContent = `вчера, ${lastLogin.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' })}`;
                } else {
                    profileLastLogin.textContent = lastLogin.toLocaleDateString('ru-RU', { day: 'numeric', month: 'long' });
                }
            }
        }
    }
}

export default Account;
