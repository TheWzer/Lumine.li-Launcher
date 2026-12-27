#!/bin/sh
set -eu

API_BASE="${1:-https://launcher-api.lumine.li}"
case "$API_BASE" in
    https://*|http://*) ;;
    *) echo "Некорректный URL LaunchServer API." >&2; exit 1 ;;
esac
API_BASE="${API_BASE%/}"
TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT HUP INT TERM

download() {
    platform="$1"
    output="$2"
    url="$API_BASE/api/updates/download/$platform"

    if command -v curl >/dev/null 2>&1; then
        curl --fail --location --silent --show-error "$url" --output "$output"
    elif command -v wget >/dev/null 2>&1; then
        wget -q "$url" -O "$output"
    else
        echo "Нужен curl или wget для загрузки лаунчера." >&2
        exit 1
    fi
}

run_privileged() {
    if [ "$(id -u)" -eq 0 ]; then
        "$@"
    elif command -v sudo >/dev/null 2>&1; then
        sudo "$@"
    else
        echo "Для установки пакета нужен root или sudo. Можно установить AppImage без sudo." >&2
        return 1
    fi
}

OS_ID=""
OS_LIKE=""
if [ -r /etc/os-release ]; then
    . /etc/os-release
    OS_ID="${ID:-}"
    OS_LIKE="${ID_LIKE:-}"
fi

case " $OS_ID $OS_LIKE " in
    *debian*|*ubuntu*|*linuxmint*|*pop*)
        PACKAGE="$TMP_DIR/lumine-launcher.deb"
        echo "Обнаружен Debian/Ubuntu. Загружаю актуальный DEB…"
        download "linux-x86_64-deb" "$PACKAGE"
        if command -v apt-get >/dev/null 2>&1; then
            run_privileged apt-get install -y "$PACKAGE"
        else
            run_privileged dpkg -i "$PACKAGE"
        fi
        echo "Lumine.li Launcher установлен."
        ;;
    *fedora*|*rhel*|*centos*|*rocky*|*almalinux*|*opensuse*|*suse*|*" ol "*)
        PACKAGE="$TMP_DIR/lumine-launcher.rpm"
        echo "Обнаружен Fedora/RHEL. Загружаю актуальный RPM…"
        download "linux-x86_64-rpm" "$PACKAGE"
        if command -v dnf >/dev/null 2>&1; then
            run_privileged dnf install -y "$PACKAGE"
        elif command -v yum >/dev/null 2>&1; then
            run_privileged yum install -y "$PACKAGE"
        elif command -v zypper >/dev/null 2>&1; then
            run_privileged zypper --non-interactive install "$PACKAGE"
        else
            run_privileged rpm -Uvh "$PACKAGE"
        fi
        echo "Lumine.li Launcher установлен."
        ;;
    *)
        echo "Пакетный установщик для '$OS_ID' недоступен. Устанавливаю AppImage в ~/.local/opt/lumine-launcher…"
        APP_DIR="$HOME/.local/opt/lumine-launcher"
        BIN_DIR="$HOME/.local/bin"
        mkdir -p "$APP_DIR" "$BIN_DIR"
        APP_IMAGE="$APP_DIR/Lumine.li.AppImage"
        download "linux-x86_64-appimage" "$APP_IMAGE"
        chmod +x "$APP_IMAGE"
        ln -sf "$APP_IMAGE" "$BIN_DIR/lumine-launcher"
        echo "Установка завершена: $BIN_DIR/lumine-launcher"
        case ":${PATH}:" in
            *":$BIN_DIR:"*) ;;
            *) echo "Добавь $BIN_DIR в PATH, если команда lumine-launcher не находится." ;;
        esac
        ;;
esac
