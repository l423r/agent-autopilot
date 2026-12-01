# Уровни моделей Codex — итоговый артефакт

## Модели и усилия

| Уровень | Модель Codex | Усилие рассуждения |
| --- | --- | --- |
| `light` | `gpt-6-luna` | `low` |
| `standard` | `gpt-6.1-sol` | `medium` |
| `advanced` | `gpt-6.1-sol` | `high` |

Пары подтверждены каталогом Codex в Task 1. На изолированном стенде с подставным
Codex проверены переданные аргументы, CLI и HTTP-статус, план и статистика.
После контролируемого сбоя повтор перешёл со standard на advanced. План закрылся
3/3, статистика учла четыре попытки. [Журнал стенда](2026-12-01-codex-model-tiers.task5/stand.log).

## Проверки после ревью

- `npm test` на снимке `4fe7495` с исправлениями тестов Task 5 — код 0, 576 успешно, 0 провалов. [Полный вывод](2026-12-01-codex-model-tiers.task5/npm-test.log).
- Статус активной попытки — [390 px](2026-12-01-codex-model-tiers.task5/status-390.png), [1440 px](2026-12-01-codex-model-tiers.task5/status-1440.png).
- Вкладка плана — [390 px](2026-12-01-codex-model-tiers.task5/plan-390.png), [1440 px](2026-12-01-codex-model-tiers.task5/plan-1440.png).

Все четыре PNG открыты в `view_image`. На обеих ширинах читаются уровень
и модель активной попытки, метки задач и статистика. В видимых подписях
отсутствуют исторические названия моделей Claude.

## Обновление рабочего пульта после отдельного согласования

1. Установите согласованную ревизию, включающую `4fe7495`, в
   `/root/agent-autopilot`. Перед перезапуском дождитесь завершения активной
   попытки по статусу пульта.
2. Определите файл конфига для обеих служб. По умолчанию это
   `/root/agent-autopilot/config.json`. Если в окружении службы задан
   `AUTOPILOT_CONFIG`, подставьте его значение в `cfg`. Сделайте резервную копию
   выбранного файла.

   ```sh
   cfg=/root/agent-autopilot/config.json
   backup="$cfg.before-model-tiers.$(date +%Y%m%d-%H%M%S)"
   cp -p -- "$cfg" "$backup"
   ```
3. В существующем JSON задайте `defaultModel` и обновите три записи в
   `codexModels` по фрагменту ниже. Сохраните прочие настройки файла.
   Новые ключи уровней имеют приоритет над историческими ключами.

   ```json
   {
     "defaultModel": "standard",
     "codexModels": {
       "light": { "model": "gpt-6-luna", "effort": "low" },
       "standard": { "model": "gpt-6.1-sol", "effort": "medium" },
       "advanced": { "model": "gpt-6.1-sol", "effort": "high" }
     }
   }
   ```

4. Из `/root/agent-autopilot` выполните `AUTOPILOT_CONFIG="$cfg" node autopilot.mjs status`
   и убедитесь, что команда завершилась с кодом 0. Затем перезапустите обе службы
   и проверьте пульт. При заданном `webPort` используйте его вместо `7690`.

   ```sh
   systemctl restart agent-autopilot.service agent-autopilot-web.service
   systemctl status agent-autopilot.service agent-autopilot-web.service --no-pager
   curl -fsS http://127.0.0.1:7690/api/status
   ```

5. Проверьте, что веб-служба активна и `/api/status` отвечает. Служба
   автопилота может штатно завершиться, если план готов, остановлен или ждёт
   ручного шага. Сверьте статус CLI с вкладкой «Статус». При активной попытке сверьте
   подпись уровня, фактической модели и усилия. При сбое верните резервную
   копию (`cp -p -- "$backup" "$cfg"`) и согласованную предыдущую ревизию, затем повторите перезапуск
   и проверку статуса.
