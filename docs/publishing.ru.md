# Публикация Harbour на GitHub

Архив для Harness содержит готовый клиент, сервер и описание плагина. Для установки передайте прямую HTTPS-ссылку на архив из Assets релиза. Пользователь вставляет её в **Плагины → Добавить плагин**.

## Публикация в npm

Первая версия публикуется через `npm stage publish` с последующим подтверждением в **Staged Packages** на npmjs.com. Для следующих релизов укажите в настройках пакета **Trusted Publisher** с владельцем `lamzlo`, репозиторием `harbour-remote` и файлом `npm-publish.yml`. Разрешите `npm publish`. После публикации стабильного GitHub Release этот workflow сверяет архив и его версию, затем публикует его в npm. Для повторного запуска укажите тег релиза в **Actions → Publish Harbour to npm → Run workflow**.

Когда версия появилась в npm, установите `dsh-harbour-remote` по имени через **Плагины → Добавить плагин**. Для перехода с архива потребуется одна переустановка. Последующие версии будут доступны в разделе **Версии**.

## Проверить архив локально

```sh
npm run check:client
npm test
mkdir -p release
npm pack --ignore-scripts --pack-destination release
(cd release && sha256sum dsh-harbour-remote-0.4.0.tgz > SHA256SUMS)
```

После изменения клиента выполните `npm run build:client` и добавьте обновлённую сборку в коммит. Harness загружает собранный файл из пакета.

## Отправить репозиторий и создать черновик релиза

Создайте пустой репозиторий в нужном аккаунте GitHub с выбранной видимостью. Войдите локально с `gh auth login` или используйте настроенный Git-клиент с правами записи. Затем отправьте ветку и тег.

```sh
git remote add origin https://github.com/OWNER/REPO.git
git push -u origin main
git push origin v0.4.0
```

На теге GitHub Actions проверит сборку на Linux и Windows, соберёт архив и прикрепит архив с контрольной суммой к черновику релиза. Проверьте Assets и нажмите **Publish release**. Адрес для установки появится после публикации.

```text
https://github.com/OWNER/REPO/releases/download/v0.4.0/dsh-harbour-remote-0.4.0.tgz
```

Контрольная сумма позволяет сверить полученный файл с релизом. Приглашения Desktop выпускаются отдельно на сервере и привязывают доступ к выбранному рабочему пространству. [Подключение Desktop](desktop.ru.md)
