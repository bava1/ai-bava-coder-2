# Аудит VS Bava Code для Stage B1

Исследован снимок `7f458e7755ec6e3ef6a5385f16694d8071aabea2` в `D:\Neural\AgentTests\vs-bava-code`. На момент проверки рабочее дерево было чистым. Исходники исследованы в режиме чтения. Для исторического контекста проверен коммит `5a66c25` с упоминанием тестов Nemotron.

| Файлы VS Bava Code | Что установлено |
| --- | --- |
| `src/providers/catalog.ts`, `src/llm/index.ts`, `src/llm/providerRetry.test.ts` | В текущем каталоге нет встроенного NVIDIA Provider. Для OpenAI-совместимых записей фабрика создаёт `OpenAICompatibleProvider`. В тесте NVIDIA задан как конфигурация этого адаптера с базовым URL `https://integrate.api.nvidia.com/v1` и историческим идентификатором модели `nvidia/llama-3.1-nemotron-70b-instruct`. Тест использует подмену API. |
| `src/llm/LLMProvider.ts`, `src/llm/OpenAICompatibleProvider.ts`, `src/llm/sse.ts` | Адаптер отправляет `POST /chat/completions` с Bearer-авторизацией, выбранной моделью и сообщениями из истории. Считывает SSE порциями, собирает ответ и передаёт дельты вызывающему коду. Контроллер запроса связывает отмену вызывающего кода с тайм-аутом. Временные HTTP-ошибки имеют ограниченные повторы с задержкой, включая обработку `Retry-After`. |
| `src/panel/settingsStore.ts`, `src/panel/config.ts`, `src/panel/ChatViewProvider.ts`, `src/webview/SettingsPanel.tsx` | Активный провайдер и модель для каждого провайдера сохраняются через `ExtensionContext.globalState`. Существующая настройка модели также использует `workspace.getConfiguration`. Ключ вводится через маскированный `showInputBox` и хранится по провайдеру в `ExtensionContext.secrets`. Webview получает состояние конфигурации через сообщения хоста. |
| `src/agent/AgentCore.ts`, `src/llm/providerRateLimit.test.ts`, `src/llm/sse.test.ts` | В расширении жизненным циклом генерации управляет AgentCore. Тесты охватывают разбор SSE, временные ошибки и ограничения API. Контракт адаптера связан с типами истории AgentCore и несёт поля вызовов инструментов. |

### Сильные стороны и ограничения

Провайдер отделён от Webview. SSE-декодер учитывает границы сетевых порций, а сигнал отмены проходит до HTTP-запроса. Долговременные настройки и ключ хранятся раздельно. Хост расширения обеспечивает диалог ввода, операции с секретами, конфигурацию, workspace и транспорт сообщений для Webview.

Тестовый запрос к исторической модели не подтверждает её текущую доступность. Общий адаптер принимает пользовательские endpoint и модель, а подписи ошибок могут опираться на тело ответа сервиса. Для Windows Preview эти возможности расширяют область сетевых настроек и требуют отдельного контроля вывода ошибок. React-компоненты и AgentCore привязаны к большему набору задач, чем текстовый чат B1.

### Решения для AI-Bava-Coder-2

- Реализовать самостоятельный адаптер NVIDIA за интерфейсом TypeScript и проверять запросы через подмену `fetch`. Текущий хост и поддерживаемые модели сверять с документацией NVIDIA. [NVIDIA Build API](https://docs.api.nvidia.com/nim/reference/nvidia-nemotron-3-5-lightning-30b-a3b-infer)
- Ограничить endpoint и список моделей в Main Process. Хранить недавние завершённые пары сообщений в памяти, передавать текстовые дельты по узкому IPC и отменять запрос через `AbortController`. Повтор запускать по действию пользователя, чтобы избежать повторного списания кредитов без его участия.
- Оставить HTML/CSS/TypeScript Renderer. Принимать ключ через нативный диалог Windows и сохранять только шифротекст с помощью Electron `safeStorage`. [Electron safeStorage](https://www.electronjs.org/docs/latest/api/safe-storage)
