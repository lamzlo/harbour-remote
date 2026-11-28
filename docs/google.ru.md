# Вход через Google в Harbour Desktop

Для входа с ПК требуется HTTPS-адрес Harbour. В Google Cloud создайте OAuth-клиент типа **Web application**. В список разрешённых URI перенаправления добавьте `https://ваш-сервер/harbour/google/callback` с точным адресом и портом. Если OAuth-приложение находится в режиме тестирования, добавьте нужные Google-аккаунты в список тестовых пользователей. [Настройка Google OAuth](https://developers.google.com/identity/protocols/oauth2/web-server)

Задайте переменные в окружении серверного процесса Harness. Держите файл с секретом закрытым для других пользователей. В качестве `workspace` указывайте ID из вывода `harbour catalog`.

```text
HARBOUR_GOOGLE_CLIENT_ID=YOUR_CLIENT_ID.apps.googleusercontent.com
HARBOUR_GOOGLE_CLIENT_SECRET=YOUR_CLIENT_SECRET
HARBOUR_GOOGLE_ACCESS={"owner@example.com":{"workspace":"WORKSPACE_ID","scope":"control"},"reader@example.com":{"workspace":"WORKSPACE_ID","scope":"read"}}
```

Перезапустите Harness после настройки окружения. На ПК откройте **Harbour → Войти через Google**, укажите HTTPS-адрес сервера и откройте системный браузер. Войдите в Google и подтвердите подключение, сверив рабочую область, права и код, показанный в Desktop. Настройки подключения позволяют отозвать устройство. Чтобы закрыть доступ аккаунту, удалите его из списка на сервере и отзовите ранее выданные устройства.

Если ваш сервер доступен только через Tailscale, браузер и Desktop должны иметь доступ к нему. Учётные данные Google остаются у Google, а ключ Harbour хранится в профиле Desktop.
