import bridge from '@vkontakte/vk-bridge';
import { APP_ID, MAX_GROUPS, MAX_MEMBERS, initializeBridge, findPeople, safeMessage } from './vk.js';

const form = document.querySelector('#search-form');
const query = document.querySelector('#query');
const search = document.querySelector('#search');
const status = document.querySelector('#status');
const result = document.querySelector('#result');
const title = document.querySelector('#result-title');
const communities = document.querySelector('#communities');
const warnings = document.querySelector('#warnings');
const empty = document.querySelector('#empty');
const idList = document.querySelector('#id-list');
const ids = document.querySelector('#ids');
const download = document.querySelector('#download');
const copy = document.querySelector('#copy');
let busy = false;
let connected = false;
let reloadRequired = false;
let resultText = '';

const insideVK = new URLSearchParams(location.search).get('vk_app_id') === String(APP_ID);
document.querySelector('#limits').textContent =
  `До ${MAX_GROUPS} сообществ и до ${MAX_MEMBERS.toLocaleString('ru-RU')} участников каждого.`;

// Bridge подключается при открытии страницы. Разрешение запрашивается только при поиске.
if (insideVK) {
  initializeBridge(bridge).then(() => {
    connected = true;
    query.disabled = false;
    search.disabled = false;
    status.textContent = 'Введите тему и нажмите «Найти».';
  }).catch(error => {
    status.textContent = `${safeMessage(error)} Перезагрузите страницу приложения.`;
  });
} else {
  document.querySelector('#preview').hidden = false;
  status.textContent = 'Для поиска откройте приложение в VK.';
}

function clearResult() {
  result.hidden = true;
  title.textContent = '';
  communities.textContent = '';
  warnings.textContent = '';
  warnings.hidden = true;
  ids.value = '';
  resultText = '';
  idList.hidden = true;
  empty.hidden = true;
}

form.addEventListener('submit', async event => {
  event.preventDefault();
  if (busy || !connected || reloadRequired) return;
  query.value = query.value.trim().replace(/\s+/g, ' ');
  clearResult();
  if (!query.reportValidity()) return;

  busy = true;
  query.disabled = true;
  search.disabled = true;
  form.setAttribute('aria-busy', 'true');
  search.textContent = 'Ищем…';
  status.textContent = 'Начинаем поиск…';
  try {
    const audience = await findPeople(bridge, query.value, message => {
      status.textContent = message;
    });
    resultText = audience.ids.join('\n');
    ids.value = resultText;
    title.textContent = `Найдено ID: ${audience.ids.length.toLocaleString('ru-RU')}`;
    communities.textContent = audience.groups.length
      ? `Сообщества: ${audience.groups.map(group => group.name).join(', ')}.`
      : 'Открытые сообщества по этой теме не найдены.';
    const notes = [...audience.warnings];
    if (audience.limited) notes.push('Сработал лимит поиска: список может включать не всех участников.');
    warnings.textContent = notes.join(' ');
    warnings.hidden = notes.length === 0;
    empty.hidden = audience.ids.length > 0;
    idList.hidden = audience.ids.length === 0;
    result.hidden = false;
    status.textContent = audience.warnings.length
      ? 'Поиск завершён с пропусками. Причины указаны под списком сообществ.'
      : audience.ids.length ? 'Готово. Список можно скачать или скопировать.' : 'Поиск завершён.';
  } catch (error) {
    clearResult();
    reloadRequired = error?.reloadRequired === true;
    status.textContent = safeMessage(error);
    if (reloadRequired) status.textContent += ' Перезагрузите страницу перед новым поиском.';
  } finally {
    busy = false;
    query.disabled = false;
    search.disabled = reloadRequired;
    search.textContent = 'Найти';
    form.setAttribute('aria-busy', 'false');
  }
});

// Скачивание и копирование используют уже готовый список, без нового запроса в VK.
download.addEventListener('click', () => {
  if (!resultText || busy) return;
  const file = new Blob([`${resultText}\n`], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(file);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'vk_ids.txt';
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});

copy.addEventListener('click', async () => {
  if (!resultText || busy) return;
  const text = resultText;
  copy.disabled = true;
  try {
    await navigator.clipboard.writeText(text);
    if (text === resultText && !busy) status.textContent = 'ID скопированы.';
  } catch {
    if (text === resultText && !busy) {
      ids.focus();
      ids.select();
      status.textContent = 'Список выделен. Нажмите Ctrl+C или ⌘C, чтобы скопировать его.';
    }
  } finally {
    copy.disabled = false;
  }
});
