# Git и GitHub: только Rust/Tauri-версия

## 1. Установить Git

Официальный установщик: https://git-scm.com/download/win

После установки откройте новый PowerShell. Проверьте `git --version`.
Либо используйте GitHub Desktop: https://desktop.github.com/

## 2. Создать приватный репозиторий

GitHub → New repository → имя `wavely` → Private. Не добавляйте автоматически README, .gitignore и LICENSE: README и исключения уже есть в проекте, лицензию выберите отдельно.

Скопируйте HTTPS-адрес созданного репозитория. Токен GitHub нельзя включать в URL или файлы проекта. При push используйте браузерную авторизацию Git Credential Manager либо GitHub Desktop.

## 3. Инициализировать локально

Откройте терминал в корне проекта:

```powershell
git init -b main
git config user.name "YOUR_NAME"
git config user.email "YOUR_GITHUB_NOREPLY_EMAIL"
git status --short --untracked-files=all
```

Замените имя/email своими. GitHub предоставляет noreply email в Settings → Emails. Локальная настройка не изменяет другие проекты.

В .gitignore уже исключены electron/, main.js, preload.js, старые бэкапы, .env, утилиты exe, release/, target/, node_modules/ и личные данные. Старые исходники остаются на диске, но не публикуются.

## 4. Проверить и сделать первый коммит

```powershell
git add README.md .gitignore package.json package-lock.json frontend rust-player bin docs
git diff --cached --stat
git diff --cached --name-only
git diff --cached
```

Проверьте, что нет .env, cookies, библиотеки, паролей, exe/ZIP и старого Electron-кода. Не используйте `git add -f`, чтобы обходить исключения. `rust-player/Cargo.lock` нужно включить: это lockfile приложения.

```powershell
git commit -m "Initialize Wavely Tauri player"
git remote add origin https://github.com/YOUR_USERNAME/wavely.git
git push -u origin main
```

В remote URL замените YOUR_USERNAME на свой аккаунт. Эти команды приведены как инструкция: агент не выполнял init/commit/push и не создавал репозиторий.

## 5. Раздача готовой программы

GitHub → Releases → Draft a new release. Создайте новый тег версии, например v0.1.0, опишите ограничения и прикрепите готовый ZIP из release/. Установщик старой Electron-версии 0.9.7 сюда не добавляйте.

Перед публикацией ZIP проверяйте его состав: только exe, внешние утилиты, необходимые лицензионные уведомления и инструкция. Не включайте app-data, profiles/cookies, .env, library.json и бэкапы.

Сначала дайте архив одному тестировщику. Private-репозиторий и его Releases недоступны всем: чтобы любой мог скачать программу, понадобится публичный release-репозиторий либо другой публичный хостинг. Можно держать исходники приватными, а сборки — в отдельном публичном репозитории.

## Что ещё выбрать

- Публичные исходники или приватные.
- Лицензию собственного кода (не добавляется автоматически).
- Имя репозитория и описание.
- Проверенный состав portable и уведомления о лицензиях зависимостей.

GitHub не снимает ограничений YouTube/VK и не подписывает exe. SmartScreen может предупреждать о неподписанных сборках.
