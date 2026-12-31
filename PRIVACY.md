# Lumine.li Launcher Privacy Policy

Last updated: December 27, 2026

This policy describes information handled by the Lumine.li Launcher.

## Information the launcher sends

- **Sign-in:** When you submit the login form, the launcher sends your username or email, password, and optional two-factor code over HTTPS to the configured LaunchServer. The server verifies the account against the Lumine.li Azuriom database. The launcher does not save your password.
- **Remember me:** If enabled, the launcher stores the returned session token in the operating system credential store. If disabled, it removes the saved token.
- **HWID check:** After sign-in, the launcher sends the disk serial and available hardware attributes (baseboard serial, graphics/display identifiers, memory, CPU counts/frequency, bitness and battery presence) to LaunchServer for hardware checks and registration. Some attributes may be unavailable on a device and are sent as empty values. The service operator uses this data for account hardware binding and enforcement configured for the service.
- **Profiles and game files:** The launcher requests profile configuration and downloads profile files from LaunchServer. It also downloads Minecraft metadata and assets from Mojang services, Forge libraries from Forge Maven, and Java from Adoptium.
- **Launcher updates:** The launcher checks LaunchServer for a signed update and downloads the platform update package when an update is applied.
- **Server status:** To show player counts, the launcher sends the selected public Minecraft server address to api.mcsrvstat.us. This request does not include the player's account token.
- **News and skins:** News and player skin/cape images are requested from LaunchServer, which can proxy requests to Lumine.li website services.

The launcher has no analytics or advertising telemetry. Game output is shown in the local console and is not automatically uploaded by the launcher.

## Information stored on your device

Preferences and installed game files are stored in the application's local data directory. A remembered account session is stored in the operating system credential store.

## Service-side processing

LaunchServer and the Lumine.li website process account credentials, session tokens, and HWID identifiers to provide authentication and account protection. Retention and deletion of that service-side information are governed by the service operator's policies. For account-data requests, contact [Lumine.li support](https://lumine.li/support).

## Third-party services

The launcher contacts Mojang download metadata and asset services, Forge Maven, Adoptium for Java, and api.mcsrvstat.us for server status. Their own privacy policies apply to requests they receive.

## Контакты

Лаунчер передаёт данные входа и HWID на LaunchServer только при использовании соответствующих функций. Сведения о серверной обработке учётных записей уточняйте в [поддержке Lumine.li](https://lumine.li/support).
