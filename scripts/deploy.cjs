// Официальный загрузчик иногда печатает токен. Показываем только известные статусы.
const print = console.log.bind(console);
const statuses = [
  ['Try to retrieve access token', 'VK: требуется авторизация хостинга.'],
  ['Token is saved in config store', 'VK: ключ хостинга сохранён локально.'],
  ['Deploy success', 'VK: файлы загружены.'],
  ['Deploy confirmed successfully', 'VK: размещение подтверждено.'],
  ['Please, confirm deploy on your phone', 'VK: подтвердите размещение на телефоне.'],
  ['URLs changed for dev', 'VK: версия для разработки обновлена.'],
];
function safeLog(...args) {
  const text = args.filter(value => typeof value === 'string').join(' ')
    .replace(/\x1b\[[0-9;]*m/g, '');
  const status = statuses.find(([match]) => text.includes(match));
  if (status) print(status[1]);
  const version = text.match(/^Uploaded version (\d+)!$/);
  if (version) print('VK: загружена версия ' + version[1]);
}
console.log = console.info = safeLog;
console.warn = console.error = (...args) => {
  const text = args.map(value => String(value)).join(' ').replace(/\x1b\[[0-9;]*m/g, '');
  const code = text.match(/(?:^|Error: )(\d{1,4}):/)?.[1];
  const network = ['ENOTFOUND', 'ECONNRESET', 'ETIMEDOUT', 'ECONNREFUSED'].find(kind => text.includes(kind));
  print('VK: ошибка размещения' + (code ? ' (код ' + code + ')' : '')
    + (network ? ' (' + network + ')' : '') + '. Подробности с ключами скрыты.');
};

// Даже переменные окружения не должны переключить загрузку на production или другое приложение.
const config = require('../vk-hosting-config.json');
config.update_prod = false;
config.update_dev = true;
config.debug = false;
delete config.test_group_name;
process.env.MINI_APPS_ENVIRONMENT = 'dev';
process.env.MINI_APPS_APP_ID = String(config.app_id);

require('@vkontakte/vk-miniapps-deploy').run(config).then(ok => {
  process.exitCode = ok ? 0 : 1;
}).catch(() => {
  console.error();
  process.exitCode = 1;
});
